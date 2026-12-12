/**
 * viva-host: Viva's thin single-channel host adapter inside DSH.
 *
 * Replaces `@deepseek-ai/dsh-acp-app` + `@deepseek-ai/dsh-acp` + separate `assistant-stream` / `fork` / `steer-report`
 * channels with one authenticated `node:net` JSON-RPC 2.0 stream:
 * - Owns top-level Agent handles (`session.create`, `session.resume`, `session.close`, `session.setConfig`,
 *   `session.prompt`, `session.cancel`, `session.steer`, `session.fork`), keeping `installModelSelection`,
 *   `attachments.saveImages`, `tokenMeter` usage, `approval/request`, and quiescent subagent/flush teardown.
 * - Streams gated `viva_stream` (`start` / `delta` / `block` / `settle`), `tool_call`, `tool_call_update`,
 *   `usage_update`, `config_option_update`, and durable `report_written` / `report_read` receipts in strict wire order
 *   before resolving `session.prompt`.
 * - Provides `ctx.vivaHost` so `viva-routing` plugs its output gate, handover `announce`, and `routing.*` RPCs in
 *   through a narrow interface rather than coupling policy into the transport layer.
 */
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, errorChain, type UserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, pluginRecordOf, SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'

const ADOPT_WORKTREES_RECORD = 'plugin:viva-host/adopt-worktrees' as const

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:viva-host/adopt-worktrees': HostWorktreeAdoptionGrant
  }
}

type TurnEndReason = Extract<SessionEvent, { readonly type: 'turn/end' }>['data']['reason']
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  HOST_RPC_INTERNAL_ERROR,
  HOST_RPC_INVALID_PARAMS,
  HostRpcError,
  type BackendToHostRequests,
  type DshSessionRole,
  type HostStopReason,
  type HostToBackendRequests,
  type HostWorktreeAdoptionGrant,
} from '../../src/shared/dsh-host-protocol.ts'
import { awaitHostBootstrap } from '../../src/shared/node/dsh-host-bootstrap.ts'
import { browserToolTimeoutMs } from '../../src/shared/browser-tool.ts'
import { t } from '../../src/shared/i18n/translate.ts'
import { connectLocalIpcClient, type RpcPeer } from '../../src/shared/node/dsh-ipc-transport.ts'
import { MAX_STEER_WIRE_CHARS, parseSteerSource } from '../../src/shared/steer.ts'
import type { ProviderRequestLimitSpec } from '../../src/shared/provider-request-limits.ts'
import { admitPromptBlocks, projectToolResultContent, supportsImagePrompts } from './lib/content.ts'
import { installMalformedResponseFallbackRetry } from './lib/malformed-retry.ts'
import { HostModelControl } from './lib/model-control.ts'
import { installRequestBodyGuard } from './lib/request-body-guard.ts'
import { createReportDesk, type ReportAgent, type ReportMessage } from './lib/reports.ts'
import {
  VivaHostService,
  type HostPluginPort,
  type HostRouteDecision,
  type HostRoutingHandlers,
  type HostStreamGate,
  type HostWorkerRole,
} from './lib/service.ts'
import { progressPermit } from './lib/task-progress.ts'
import { isProgressRequest } from '../../src/shared/task-progress.ts'
import { forkSession } from './lib/session-fork.ts'
import {
  createSessionTurnStream,
  isReplacementEvent,
  type ActiveTurnStream,
  type AssistantStreamFrameLike,
  type SessionTurnStream,
  type StreamableEventLike,
} from './lib/turn-stream.ts'

export {
  VivaHostService,
  type HostPluginPort,
  type HostRouteDecision,
  type HostRoutingHandlers,
  type HostStreamGate,
} from './lib/service.ts'

export const name = 'viva-host'
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']
const ProviderRequestLimitSchema = z.object({
  maxBytes: z.number().min(1).required(),
  maxRequestMb: z.number().min(0.01).required(),
  api: z.string().required(),
})

export const Config = z.object({
  provider: z.string().default('deepseek-official'),
  model: z.string().default('deepseek-v4-flash'),
  providerRequestLimits: z.dict(ProviderRequestLimitSchema).default({}),
})

function turnEndToStopReason(reason: TurnEndReason): HostStopReason {
  switch (reason.kind) {
    case 'completed': return 'end_turn'
    case 'max-tokens': return 'max_tokens'
    case 'interrupted': return 'cancelled'
    default: return 'end_turn'
  }
}

function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

async function sameDirectory(left: string | undefined, right: string): Promise<boolean> {
  if (!left) return false
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)])
    return realLeft === realRight
  } catch {
    return resolve(left) === resolve(right)
  }
}

interface InflightTurn {
  progress?: ReturnType<typeof progressPermit>
  readonly stream: ActiveTurnStream
  readonly resolve: (value: { stopReason: HostStopReason, finalReply: boolean }) => void
  readonly reject: (error: Error) => void
  readonly admissionDone: Promise<void>
  readonly finishAdmission: () => void
  readonly admissionController: AbortController
  readonly cancellationDone: { promise: Promise<unknown>, resolve: (value?: unknown) => void, reject: (err: unknown) => void }
  messageId?: string
  messageQueued: boolean
  turn?: number
  endReason?: TurnEndReason
  cancelStartedIdle: boolean
  settlementStarted: boolean
  agentError?: Error
  outputError?: Error
}

function withResolvers<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

class HostSessionRecord {
  readonly ctx: Context
  readonly agent: Agent
  readonly modelControl: HostModelControl
  private readonly disposeHandle: () => Promise<void>
  private readonly notifyUpdate: (sessionId: string, update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate) => boolean
  private readonly onReportEvent: (sessionId: string, event: SessionEvent) => Promise<void>
  private readonly turnStream: SessionTurnStream
  private outputTail: Promise<void> = Promise.resolve()
  private queuedOutputs = 0
  inflight: InflightTurn | undefined
  closing: Promise<void> | undefined

  constructor(
    ctx: Context,
    handle: AgentHandle,
    deps: {
      notifyUpdate: (sessionId: string, update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate) => boolean
      getGate: () => {
        gate: HostStreamGate
        isRevoked?: (sessionId: string) => boolean
        onFinalTextShown?: (sessionId: string) => void
      }
      onReportEvent: (sessionId: string, event: SessionEvent) => Promise<void>
    },
  ) {
    this.ctx = ctx
    this.agent = handle.agent
    this.modelControl = new HostModelControl(ctx.llm, handle.agent.model)
    this.disposeHandle = () => handle.dispose()
    this.notifyUpdate = deps.notifyUpdate
    this.onReportEvent = deps.onReportEvent
    this.turnStream = createSessionTurnStream({
      sessionId: String(handle.agent.session.id),
      emit: update => this.emitOrderedSync(update),
      getGate: deps.getGate,
    })
  }

  static async create(
    ctx: Context,
    options: {
      sessionId: SessionId
      cwd: string
      agentOptions: { provider?: string, model?: string }
      onCreated?: (agent: Agent) => void
      deps: ConstructorParameters<typeof HostSessionRecord>[2]
    },
  ): Promise<HostSessionRecord> {
    const handle = await ctx.agents.create({
      sessionId: options.sessionId,
      meta: { cwd: options.cwd },
      agentOptions: options.agentOptions as Parameters<Context['agents']['create']>[0]['agentOptions'],
      setup: agentCtx => {
        installModelSelection(agentCtx)
      },
    })
    const record = new HostSessionRecord(ctx, handle, options.deps)
    try {
      options.onCreated?.(handle.agent)
      return record
    } catch (error) {
      await record.close('Host session create initialization failed').catch(() => handle.dispose())
      throw error
    }
  }

  static async resume(
    ctx: Context,
    options: {
      sessionId: SessionId
      agentOptions: { provider?: string, model?: string }
      onCreated?: (agent: Agent) => void
      deps: ConstructorParameters<typeof HostSessionRecord>[2]
    },
  ): Promise<HostSessionRecord> {
    const handle = await ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions as Parameters<Context['agents']['resume']>[0]['agentOptions'],
      setup: agentCtx => {
        installModelSelection(agentCtx)
      },
    })
    const record = new HostSessionRecord(ctx, handle, options.deps)
    try {
      options.onCreated?.(handle.agent)
      return record
    } catch (error) {
      await record.close('Host session resume initialization failed').catch(() => handle.dispose())
      throw error
    }
  }

  owns(agent: Agent): boolean {
    return this.agent === agent
  }

  ownsSession(session: Session): boolean {
    return this.agent.session === session
  }

  assertActive(): void {
    if (this.closing !== undefined) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session is closing: ${this.agent.session.id}`)
    }
  }

  private recordOutputError(error: unknown): void {
    const inflight = this.inflight
    if (!inflight || inflight.outputError !== undefined) return
    inflight.outputError = error instanceof Error ? error : new Error(String(error))
  }

  private isProvisionalChunk(update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate): boolean {
    return update.sessionUpdate === 'viva_stream' && (update.kind === 'delta' || update.kind === 'block')
  }

  private deliverUpdate(
    sessionId: string,
    update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate,
  ): boolean {
    try {
      const accepted = this.notifyUpdate(sessionId, update)
      if (!accepted) {
        if (!this.isProvisionalChunk(update)) {
          this.recordOutputError(new Error('DSH host IPC connection closed before update delivery'))
        }
        return false
      }
      return true
    } catch (err) {
      if (this.isProvisionalChunk(update)) {
        this.ctx.logger?.warn?.(`viva-host: provisional stream chunk dropped: ${errorChain(err)}`)
        return false
      }
      this.recordOutputError(err)
      return false
    }
  }

  private emitOrderedSync(
    update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate,
  ): boolean | Promise<boolean> {
    const sessionId = String(this.agent.session.id)
    if (this.queuedOutputs === 0) {
      return this.deliverUpdate(sessionId, update)
    }
    this.queuedOutputs += 1
    const prev = this.outputTail
    const delivered = prev
      .then(() => this.deliverUpdate(sessionId, update))
      .catch(() => false)
    this.outputTail = delivered
      .then(() => {})
      .finally(() => {
        this.queuedOutputs = Math.max(0, this.queuedOutputs - 1)
      })
    return delivered
  }

  private enqueueAsync(work: () => Promise<void>): void {
    this.queuedOutputs += 1
    const prev = this.outputTail
    this.outputTail = prev
      .then(work)
      .catch(err => {
        this.ctx.logger?.warn?.(`viva-host: async event delivery failed: ${errorChain(err)}`)
      })
      .finally(() => {
        this.queuedOutputs = Math.max(0, this.queuedOutputs - 1)
      })
  }

  drainUpdates(): Promise<void> {
    return this.outputTail
  }

  topologyChanged(): void {
    this.inflight?.progress?.cancel()
    if (this.closing !== undefined) return
    void this.modelControl.options().then(configOptions => {
      if (this.closing !== undefined) return
      this.emitOrderedSync({ sessionUpdate: 'config_option_update', configOptions })
    }).catch(() => {})
  }

  announce(text: string, requestId?: string): boolean {
    const inflight = this.inflight
    if (!inflight) return false
    return inflight.stream.announce(text, Number(this.agent.session.seq), requestId)
  }

  onAssistantStream(frame: AssistantStreamFrameLike): void {
    this.inflight?.stream.onAssistantStream(frame)
  }

  onSessionEvent(session: Session, event: SessionEvent): void {
    const sessionId = String(session.id)
    if (event.type === 'turn/start' && this.inflight?.turn !== undefined) {
      this.inflight.turn = event.data.turn
      this.inflight.endReason = undefined
    }
    try {
      if (event.type === 'user/message' && !isReplacementEvent(event)) {
        this.enqueueAsync(() => this.onReportEvent(sessionId, event))
        return
      }
      if ((event.type === 'assistant/attempt' || event.type === 'assistant/message') && !isReplacementEvent(event)) {
        if (event.type === 'assistant/message') this.inflight?.progress?.observe(event.data.message.source)
        const streamEvent = event as unknown as StreamableEventLike
        if (this.inflight) {
          this.inflight.stream.onAssistantEvent(streamEvent)
        } else {
          this.turnStream.onOutOfTurnAssistantEvent(streamEvent)
        }
        if (event.type === 'assistant/message' && streamEvent.data.usage !== undefined) {
          const size = session.requestContext()?.contextWindow
          const meter = this.ctx.get('tokenMeter')
          if (size !== undefined && meter !== undefined) {
            this.emitOrderedSync({
              sessionUpdate: 'usage_update',
              used: meter.measure(session).totalTokens,
              size,
            })
          }
        }
        return
      }
      if (event.type === 'tool/call') {
        this.emitOrderedSync({
          sessionUpdate: 'tool_call',
          toolCallId: String(event.data.callId),
          title: event.data.name,
          kind: 'other',
          status: 'in_progress',
          rawInput: parseToolArguments(event.data.arguments),
        })
        return
      }
      if (event.type === 'tool/result') {
        const message = event.data.message
        const progressTurn = this.inflight?.progress?.allowed(this.agent.model.current()) ? this.inflight.messageId : undefined
        this.enqueueAsync(async () => {
          const content = await projectToolResultContent(this.ctx, message.content)
          const status = message.isError === true ? 'failed' as const : 'completed' as const
          const toolCallId = String(message.toolCallId)
          try {
            const accepted = this.notifyUpdate(sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status,
              ...(progressTurn ? { progressTurn } : {}),
              content,
            })
            if (!accepted) {
              this.recordOutputError(new Error('DSH host IPC connection closed before update delivery'))
            }
          } catch {
            try {
              const accepted = this.notifyUpdate(sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status,
                content: [{ type: 'content', content: { type: 'text', text: '[tool output omitted: exceeds frame limit]' } }],
              })
              if (!accepted) {
                this.recordOutputError(new Error('DSH host IPC connection closed before update delivery'))
              }
            } catch {
              this.deliverUpdate(sessionId, {
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status,
              })
            }
          }
        })
      }
    } finally {
      const inflight = this.inflight
      if (inflight && event.type === 'turn/end' && inflight.turn === event.data.turn) {
        inflight.endReason = event.data.reason
        inflight.agentError = undefined
      }
    }
  }

  onInboxClaimed(message: UserMessage, turn: number): void {
    if (this.inflight && this.inflight.messageId === message.id) {
      this.inflight.turn = turn
    }
  }

  onAgentError(error: unknown): void {
    const inflight = this.inflight
    if (!inflight || !inflight.messageQueued) return
    inflight.agentError = new Error(errorChain(error))
    this.settleAfterQuiescence(inflight)
  }

  onAgentStatus(status: string): void {
    const inflight = this.inflight
    if (!inflight || !inflight.messageQueued || !inflight.admissionController.signal.aborted) return
    if (status === 'idle' || inflight.cancelStartedIdle) {
      inflight.cancellationDone.resolve(this.outputTail)
    }
  }

  async prompt(
    params: BackendToHostRequests['session.prompt']['params'],
    imageEnabled: boolean,
    assertBeforeQueue?: () => void,
  ): Promise<{ stopReason: HostStopReason, finalReply: boolean }> {
    this.assertActive()
    if (this.inflight !== undefined) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'a prompt is already in flight for this session')
    }
    const completion = withResolvers<{ stopReason: HostStopReason, finalReply: boolean }>()
    const admission = withResolvers<void>()
    const admissionController = new AbortController()
    const inflight: InflightTurn = {
      stream: this.turnStream.beginTurn(Number(this.agent.session.seq)),
      resolve: completion.resolve,
      reject: completion.reject,
      admissionDone: admission.promise,
      finishAdmission: admission.resolve,
      admissionController,
      cancellationDone: withResolvers<unknown>(),
      messageQueued: false,
      cancelStartedIdle: false,
      settlementStarted: false,
    }
    this.inflight = inflight

    let admissionFailure: unknown
    const promptSelection = this.agent.model.current()
    if (params.role === 'task') inflight.progress = progressPermit(promptSelection)
    try {
      if (this.ctx.agents.get(this.agent.id) !== this.agent) {
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'prompt was not queued: the agent was disposed')
      }
      const content = await admitPromptBlocks(this.ctx, promptSelection, params.blocks, imageEnabled, admissionController.signal)
      admissionController.signal.throwIfAborted()
      if (this.ctx.agents.get(this.agent.id) !== this.agent) {
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'prompt was not queued: the agent was disposed')
      }
      assertBeforeQueue?.()
      const message = createUserMessage({
        content,
        source: (params.source ?? { kind: 'user' }) as UserMessage['source'],
      })
      inflight.messageId = message.id
      inflight.messageQueued = true
      try {
        this.agent.followup(message)
      } catch (error) {
        inflight.messageQueued = false
        throw error
      }
    } catch (error) {
      admissionFailure = error
    } finally {
      inflight.finishAdmission()
    }

    if (inflight.admissionController.signal.aborted) {
      this.settleAfterQuiescence(inflight)
      return completion.promise
    }
    if (admissionFailure !== undefined) {
      inflight.progress?.cancel()
      this.inflight = undefined
      if (admissionFailure instanceof HostRpcError) {
        throw new HostRpcError(admissionFailure.code, admissionFailure.message, { settled: true })
      }
      throw new HostRpcError(
        HOST_RPC_INTERNAL_ERROR,
        `prompt was not queued: ${admissionFailure instanceof Error ? admissionFailure.message : String(admissionFailure)}`,
        { settled: true },
      )
    }
    this.settleAfterQuiescence(inflight)
    return completion.promise
  }

  cancel(): void {
    const inflight = this.inflight
    this.cancelPrompt('Host prompt cancelled')
    if (inflight === undefined) this.agent.cancel({ kind: 'user' })
  }

  private cancelPrompt(detail: string): void {
    const inflight = this.inflight
    if (!inflight) return
    const firstCancellation = !inflight.admissionController.signal.aborted
    if (firstCancellation) inflight.cancelStartedIdle = this.agent.status === 'idle'
    inflight.progress?.cancel()
    inflight.admissionController.abort(new Error(detail))
    this.settleAfterQuiescence(inflight)
    if (!inflight.messageQueued) {
      inflight.cancellationDone.resolve(undefined)
      return
    }
    this.agent.cancel({ kind: 'user' })
    if (firstCancellation) {
      const done = inflight.cancellationDone
      this.agent.whenIdle().then(() => done.resolve(this.outputTail), done.reject)
    }
  }

  private settleAfterQuiescence(inflight: InflightTurn): void {
    if (inflight.settlementStarted) return
    inflight.settlementStarted = true
    void (async () => {
      await inflight.admissionDone
      if (inflight.messageQueued) {
        const subagents = this.ctx.get('subagents')
        const cancelled = inflight.cancellationDone.promise
        const isCancelled = () => inflight.admissionController.signal.aborted
        const idleAt = (seq: unknown) => this.agent.status === 'idle' && this.agent.session.seq === seq
        while (true) {
          await Promise.race([this.agent.whenIdle(), cancelled])
          if (isCancelled()) break
          const idleSeq = this.agent.session.seq
          const children = await Promise.race([subagents?.waitForTreeWork(this.agent), cancelled])
          if (isCancelled()) break
          if (children || !idleAt(idleSeq)) continue
          await this.outputTail
          if (isCancelled() || idleAt(idleSeq)) break
        }
        if (isCancelled()) await cancelled
      }
      await this.outputTail
      if (this.inflight !== inflight) return
      const finalReply = inflight.stream.reconcile(
        this.agent.session.snapshotEvents() as unknown as readonly StreamableEventLike[],
      )
      await this.outputTail
      if (this.inflight !== inflight) return
      inflight.progress?.cancel()
      this.inflight = undefined

      if (inflight.admissionController.signal.aborted) {
        inflight.resolve({ stopReason: 'cancelled', finalReply: false })
        return
      }
      if (inflight.outputError !== undefined) {
        inflight.reject(new HostRpcError(HOST_RPC_INTERNAL_ERROR, `turn output delivery failed: ${inflight.outputError.message}`, { settled: true }))
        return
      }
      if (inflight.agentError !== undefined) {
        inflight.reject(new HostRpcError(HOST_RPC_INTERNAL_ERROR, `turn failed: ${inflight.agentError.message}`, { settled: true }))
        return
      }
      const end = inflight.endReason
      if (!end) {
        inflight.resolve({ stopReason: 'cancelled', finalReply: false })
      } else if (end.kind === 'error') {
        inflight.reject(new HostRpcError(HOST_RPC_INTERNAL_ERROR, `turn failed: ${end.error.message}`, { settled: true }))
      } else {
        inflight.resolve({ stopReason: turnEndToStopReason(end), finalReply })
      }
    })().catch(error => {
      if (this.inflight !== inflight) return
      inflight.progress?.cancel()
      this.inflight = undefined
      inflight.reject(new HostRpcError(HOST_RPC_INTERNAL_ERROR, `prompt settlement failed: ${errorChain(error)}`))
    })
  }

  close(detail: string): Promise<void> {
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      const failures: unknown[] = []
      const inflight = this.inflight
      this.cancelPrompt(detail)
      if (!inflight || !inflight.messageQueued) this.agent.cancel({ kind: 'user' })
      try {
        await inflight?.admissionDone
        await this.agent.whenIdle()
        await this.outputTail
      } catch (error) {
        failures.push(new Error('Host session activity drain failed', { cause: error }))
      }
      const subagents = this.ctx.get('subagents')
      try {
        await subagents?.drainDescendants([this.agent])
      } catch (error) {
        this.ctx.logger?.warn?.(`viva-host: subagent teardown failed: ${errorChain(error)}`)
        failures.push(new Error('subagent teardown failed', { cause: error }))
      }
      try {
        await this.ctx.sessions.flush(this.agent.session)
      } catch (error) {
        failures.push(new Error('Host session persistence flush failed', { cause: error }))
      }
      try {
        await this.disposeHandle()
      } catch (error) {
        failures.push(error)
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) {
        throw new AggregateError(failures, `Host session teardown failed: ${failures.map(errorChain).join('; ')}`)
      }
    })()
    return this.closing
  }
}

export function apply(
  ctx: Context,
  config: {
    provider?: string
    model?: string
    providerRequestLimits?: Readonly<Record<string, ProviderRequestLimitSpec>>
  },
  options: { port?: NodeJS.Process, peer?: RpcPeer } = {},
) {
  const port = options.port ?? process
  const persistence = ctx.sessionPersistence
  const sessions = new Map<string, HostSessionRecord>()
  const activating = new Set<string>()
  const mainSessions = new Set<string>()

  const hasHostParent = options.peer !== undefined || typeof port.send === 'function'
  let peer: RpcPeer | null = options.peer ?? null
  let closed = false
  let pluginChannelDisconnected = false
  let imagePromptEnabled = false
  let registeredStreamGate: HostStreamGate | null = null
  let onFinalTextShown: ((sessionId: string) => void) | undefined
  let routingHandlers: HostRoutingHandlers | null = null

  const MAX_BOOT_PLUGIN_MESSAGES = 512
  const pluginMessageListeners = new Set<(message: unknown) => void>()
  const pluginDisconnectListeners = new Set<() => void>()
  const pendingPluginMessages: Array<{ message: object, callback?: (error: Error | null) => void }> = []

  const failPluginChannel = (reason: Error) => {
    if (pluginChannelDisconnected) return
    pluginChannelDisconnected = true
    const dropped = pendingPluginMessages.splice(0, pendingPluginMessages.length)
    for (const item of dropped) {
      if (item.callback) queueMicrotask(() => item.callback?.(reason))
    }
    for (const listener of [...pluginDisconnectListeners]) {
      try {
        listener()
      } catch {
        // Ignore plugin disconnect listener errors during teardown.
      }
    }
  }

  const streamGate: HostStreamGate = (sessionId, step) => {
    if (registeredStreamGate) return registeredStreamGate(sessionId, step)
    return !mainSessions.has(sessionId)
  }

  const releaseMainSession = (sessionId: string) => {
    if (mainSessions.delete(sessionId)) {
      routingHandlers?.onUnbind?.(sessionId)
    }
  }

  const assertRoutingReady = () => {
    if (!routingHandlers || !registeredStreamGate) {
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'viva-routing is not ready')
    }
    return routingHandlers
  }

  const assertMainSessionBound = (sessionId: string, record: HostSessionRecord) => {
    const handlers = assertRoutingReady()
    if (!handlers.isBound(record.agent)) {
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `main session is not bound to viva-routing: ${sessionId}`)
    }
  }

  const isWorkerRole = (role: DshSessionRole | undefined): role is HostWorkerRole =>
    role === 'task' || role === 'unattended'

  const assertWorkerSessionBound = (sessionId: string, record: HostSessionRecord, role: HostWorkerRole) => {
    const handlers = assertRoutingReady()
    if (!handlers.onBindWorker || !handlers.onBindWorker(sessionId, role)) {
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `worker session is not bound to viva-routing: ${sessionId}`)
    }
    if (!handlers.isWorkerBound?.(record.agent, role)) {
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `worker session is not bound to viva-routing: ${sessionId}`)
    }
  }

  const requestCleanExit = (code = 0) => {
    const exit = ctx.get('appExit') as ((exitCode: number) => void) | undefined
    const ready = ctx.get('appReady') as { onReady: (fn: () => void) => () => void } | undefined
    if (!exit) return
    if (ready) ready.onReady(() => exit(code))
    else exit(code)
  }

  const notifyUpdate = (sessionId: string, update: import('../../src/shared/dsh-host-protocol.ts').HostSessionUpdate): boolean => {
    if (!peer) return false
    return peer.notify('session.update', { sessionId, update })
  }

  const reportAgentOf = (sessionId: string): ReportAgent | null => {
    const agent = ctx.agents.get(SessionId(sessionId))
    if (!agent) return null
    return {
      status: agent.status,
      inbox: agent.inbox as unknown as ReportAgent['inbox'],
      history: () => agent.session.snapshotEvents()
        .filter(event => event.type === 'user/message')
        .map(event => event.data as unknown as ReportMessage),
      flush: () => ctx.sessions.flush(agent.session),
    }
  }

  const readStoredReportMessages = async (sessionId: string): Promise<ReportMessage[] | null> => {
    let handle
    try {
      handle = await persistence.open(SessionId(sessionId), 'read')
    } catch (err) {
      if (err instanceof Error && err.name === 'SessionPersistenceNotFoundError') return null
      throw err
    }
    try {
      const messages: ReportMessage[] = []
      for (let offset = 0; ;) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) return messages
        for (const event of events) {
          if (event.type === 'user/message') messages.push(event.data as unknown as ReportMessage)
        }
        offset += events.length
      }
    } finally {
      await handle.close()
    }
  }

  const reports = createReportDesk({
    agentOf: reportAgentOf,
    stored: readStoredReportMessages,
    send: event => { peer?.notify('report.event', event) },
    log: message => { process.stderr.write(`[${name}] ${message}\n`) },
  })

  const ownedRecord = (agent: Agent): HostSessionRecord | undefined => {
    const record = sessions.get(String(agent.session.id))
    return record?.owns(agent) ? record : undefined
  }

  const assertOpen = () => {
    if (closed) throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'viva-host has been disposed')
  }

  const requireSession = (sessionId: string): HostSessionRecord => {
    const record = sessions.get(sessionId)
    if (!record) throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown session: ${sessionId}`)
    return record
  }

  const agentOptions = () => ({
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
  })

  const bindRoleOnCreate = (role: DshSessionRole | undefined, agent: Agent) => {
    const sid = String(agent.session.id)
    if (role === 'main') {
      const handlers = assertRoutingReady()
      handlers.onBind(sid)
    } else if (isWorkerRole(role)) {
      const handlers = assertRoutingReady()
      if (!handlers.onBindWorker || !handlers.onBindWorker(sid, role)) {
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `worker session is not bound to viva-routing: ${sid}`)
      }
    }
  }
  const worktreeAdoptionGrants = new Map<string, HostWorktreeAdoptionGrant>()

  // Provide `ctx.vivaHost` immediately so `viva-routing` can bind synchronously during boot.
  const service = new VivaHostService(ctx, {
    setStreamGate(gate, onFinal) {
      registeredStreamGate = gate
      onFinalTextShown = onFinal
      return () => {
        if (registeredStreamGate === gate) {
          registeredStreamGate = null
          onFinalTextShown = undefined
        }
      }
    },
    announce(sessionId, text, requestId) {
      return sessions.get(sessionId)?.announce(text, requestId) ?? false
    },
    async decideRoute(sessionId, requestId, plan, signal) {
      if (!peer || !peer.isConnected()) return { accepted: 'unanswered', reason: '应用未连接' }
      try {
        const result = await peer.request<HostRouteDecision>(
          'routing.decide',
          { sessionId, requestId, plan },
          { signal, timeoutMs: 60_000 },
        )
        return result
      } catch (err) {
        if (signal?.aborted) return { accepted: 'unanswered', reason: '本轮已停止' }
        return { accepted: 'unanswered', reason: err instanceof Error ? err.message : '应用未连接' }
      }
    },
    async readWorkList(sessionId, signal) {
      if (!peer?.isConnected()) return { now: Date.now(), items: [] }
      try {
        return await peer.request<HostToBackendRequests['routing.workList']['result']>(
          'routing.workList',
          { sessionId },
          { signal, timeoutMs: 3_000 },
        )
      } catch {
        return { now: Date.now(), items: [] }
      }
    },
    getWorktreeAdoptionGrant(sessionId) {
      return worktreeAdoptionGrants.get(sessionId) ?? null
    },
    notifyBudget(notice) {
      peer?.notify('routing.budgetNotice', notice)
    },
    registerRoutingHandlers(handlers) {
      routingHandlers = handlers
      return () => {
        if (routingHandlers === handlers) routingHandlers = null
      }
    },
    async executeBrowser(request, signal) {
      const current = peer
      if (!current?.isConnected() || mainSessions.has(request.sessionId)) throw new Error(t('main.browser.task.only'))
      signal.throwIfAborted()
      const cancel = () => {
        if (current.isConnected()) current.notify('browser.cancel', { sessionId: request.sessionId, callId: request.callId })
      }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        return await current.request<string>('browser.execute', request, { signal, timeoutMs: browserToolTimeoutMs(request.tool) + 5_000 })
      } catch (error) {
        if (!signal.aborted) cancel()
        throw error
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
    createPluginPort() {
      if (!hasHostParent) return null
      const pluginPort: HostPluginPort = {
        get connected() {
          return !closed && !pluginChannelDisconnected && (peer === null || peer.isConnected())
        },
        send(message, callback) {
          if (closed || pluginChannelDisconnected || (peer !== null && !peer.isConnected())) {
            if (callback) queueMicrotask(() => callback(new Error('Host IPC disconnected')))
            return false
          }
          if (peer === null) {
            if (pendingPluginMessages.length >= MAX_BOOT_PLUGIN_MESSAGES) {
              if (callback) queueMicrotask(() => callback(new Error('Host IPC startup buffer full')))
              return false
            }
            pendingPluginMessages.push({ message, ...(callback ? { callback } : {}) })
            return true
          }
          try {
            return peer.notify('plugin.message', message, callback ? err => callback(err ?? null) : undefined)
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err))
            if (callback) {
              queueMicrotask(() => callback(error))
              return false
            }
            throw error
          }
        },
        on(event: 'message' | 'disconnect', listener: ((message: unknown) => void) | (() => void)) {
          if (event === 'message') pluginMessageListeners.add(listener as (message: unknown) => void)
          else if (event === 'disconnect') pluginDisconnectListeners.add(listener as () => void)
          return pluginPort
        },
        off(event: 'message' | 'disconnect', listener: ((message: unknown) => void) | (() => void)) {
          if (event === 'message') pluginMessageListeners.delete(listener as (message: unknown) => void)
          else if (event === 'disconnect') pluginDisconnectListeners.delete(listener as () => void)
          return pluginPort
        },
      }
      return pluginPort
    },
  })
  void service

  ctx.on('session/event', (session, event) => {
    const record = sessions.get(String(session.header.id))
    if (record?.ownsSession(session)) record.onSessionEvent(session, event)
  })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    ownedRecord(agent)?.onAssistantStream(frame as Parameters<HostSessionRecord['onAssistantStream']>[0])
  })
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const record = ownedRecord(agent)
    if (record) {
      record.onInboxClaimed(message, turn)
      reports.taken(String(agent.session.id), message as unknown as ReportMessage)
    }
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (ownedRecord(agent)) {
      reports.discarded(String(agent.session.id), message as unknown as ReportMessage)
    }
  })
  ctx.on('agent/error', ({ agent, error }) => {
    ownedRecord(agent)?.onAgentError(error)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    const record = ownedRecord(agent)
    if (!record) return
    const sid = String(agent.session.id)
    record.onAgentStatus(status)
    if (status === 'running') peer?.notify('session.running', { sessionId: sid })
    else if (status === 'idle') reports.idle(sid)
  })
  ctx.on('llm/adapters-updated', () => {
    for (const record of sessions.values()) record.topologyChanged()
  })
  installMalformedResponseFallbackRetry(ctx)
  installRequestBodyGuard(ctx, { providerLimits: config.providerRequestLimits })
  ctx.on('approval/request', (request, next) => {
    const record = ownedRecord(request.agent)
    if (!record || request.callId === undefined || !peer?.isConnected()) return next()
    const callId = String(request.callId)
    return record.drainUpdates().then(async () => {
      if (!peer?.isConnected()) return 'cancelled' as const
      const reply = await peer.request<import('../../src/shared/dsh-host-protocol.ts').HostToBackendRequests['permission.request']['result']>(
        'permission.request',
        {
          sessionId: String(record.agent.session.id),
          toolCall: { toolCallId: callId },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
        { signal: request.signal },
      ).catch(() => ({ outcome: { outcome: 'cancelled' as const } }))
      if (reply.outcome.outcome === 'cancelled') return 'cancelled' as const
      return reply.outcome.optionId === 'allow-once' ? 'allowed-once' as const : 'rejected' as const
    })
  })

  const recordDeps: ConstructorParameters<typeof HostSessionRecord>[2] = {
    notifyUpdate,
    getGate: () => ({
      gate: streamGate,
      isRevoked: sessionId => mainSessions.has(sessionId) && (!registeredStreamGate || !routingHandlers),
      onFinalTextShown,
    }),
    onReportEvent: async (sessionId, event) => {
      if (event.type === 'user/message') {
        await reports.written(sessionId, event.data as unknown as ReportMessage)
      }
    },
  }

  function wirePeerHandlers(connected: RpcPeer) {
    connected.onNotification('plugin.message', raw => {
      if (closed) return
      for (const listener of [...pluginMessageListeners]) {
        try {
          listener(raw)
        } catch (err) {
          process.stderr.write(`[${name}] plugin message listener error: ${err instanceof Error ? err.message : String(err)}\n`)
        }
      }
    })

    const queuedBootMessages = pendingPluginMessages.splice(0, pendingPluginMessages.length)
    for (const item of queuedBootMessages) {
      try {
        connected.notify('plugin.message', item.message, item.callback ? err => item.callback?.(err ?? null) : undefined)
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        if (item.callback) queueMicrotask(() => item.callback?.(error))
      }
    }

    connected.onRequest('host.initialize', async () => {
      assertOpen()
      imagePromptEnabled = await supportsImagePrompts(ctx, config.provider, config.model)
      return { imagePromptEnabled, canResume: true }
    })

    connected.onRequest('session.create', async raw => {
      assertOpen()
      const params = raw as BackendToHostRequests['session.create']['params']
      if (!params?.cwd || !isAbsolute(params.cwd)) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `cwd must be an absolute path: ${String(params?.cwd)}`)
      }
      const sessionId = brandString<SessionId>(randomUUID())
      const sid = String(sessionId)
      const normalizedAdoptGrant: HostWorktreeAdoptionGrant | null = (
        params.adoptWorktrees
        && typeof params.adoptWorktrees.previousSessionId === 'string'
        && params.adoptWorktrees.previousSessionId
        && Array.isArray(params.adoptWorktrees.branches)
      )
        ? {
            previousSessionId: params.adoptWorktrees.previousSessionId,
            branches: params.adoptWorktrees.branches.filter((b): b is string => typeof b === 'string' && b.length > 0),
          }
        : null
      if (normalizedAdoptGrant) {
        worktreeAdoptionGrants.set(sid, normalizedAdoptGrant)
      }
      if (params.role === 'main') {
        const handlers = assertRoutingReady()
        mainSessions.add(sid)
        handlers.onBind(sid)
      }
      let record: HostSessionRecord
      try {
        record = await HostSessionRecord.create(ctx, {
          sessionId,
          cwd: params.cwd,
          agentOptions: agentOptions(),
          onCreated: agent => bindRoleOnCreate(params.role, agent),
          deps: recordDeps,
        })
      } catch (error) {
        worktreeAdoptionGrants.delete(sid)
        releaseMainSession(sid)
        throw error
      }
      if (closed) {
        worktreeAdoptionGrants.delete(sid)
        releaseMainSession(sid)
        await record.close('connection closed during session.create')
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'connection closed during session.create')
      }
      sessions.set(sid, record)
      try {
        if (params.role === 'main') assertMainSessionBound(sid, record)
        else if (isWorkerRole(params.role)) assertWorkerSessionBound(sid, record, params.role)
        if (normalizedAdoptGrant) {
          appendPluginRecord(record.agent.session, ADOPT_WORKTREES_RECORD, normalizedAdoptGrant)
        }
        const configOptions = await record.modelControl.options()
        assertOpen()
        await ctx.sessions.flush(record.agent.session)
        assertOpen()
        return { sessionId: sid, configOptions }
      } catch (error) {
        sessions.delete(sid)
        worktreeAdoptionGrants.delete(sid)
        releaseMainSession(sid)
        await record.close('session.create activation failed')
        throw error
      }
    })

    connected.onRequest('session.resume', async raw => {
      assertOpen()
      const params = raw as BackendToHostRequests['session.resume']['params']
      if (!params?.cwd || !isAbsolute(params.cwd)) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `cwd must be an absolute path: ${String(params?.cwd)}`)
      }
      const sid = String(params.sessionId ?? '')
      if (!sid) throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'sessionId is required')
      const branded = brandString<SessionId>(sid)
      if (sessions.has(sid) || activating.has(sid) || ctx.sessions.get(branded) !== undefined) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session is already active: ${sid}`)
      }
      activating.add(sid)
      try {
        const persisted = (await persistence.stat(branded))?.header
        if (!persisted || persisted.origin === 'subagent') {
          throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session is not resumable: ${sid}`)
        }
        if (!(await sameDirectory(persisted.cwd, params.cwd))) {
          throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session cwd does not match: ${params.cwd}`)
        }
        if (params.role === 'main') {
          const handlers = assertRoutingReady()
          mainSessions.add(sid)
          handlers.onBind(sid)
        }
        let record: HostSessionRecord
        try {
          record = await HostSessionRecord.resume(ctx, {
            sessionId: branded,
            agentOptions: agentOptions(),
            onCreated: agent => bindRoleOnCreate(params.role, agent),
            deps: recordDeps,
          })
        } catch (error) {
          releaseMainSession(sid)
          throw error
        }
        if (!(await sameDirectory(record.agent.session.header.cwd, params.cwd))) {
          releaseMainSession(sid)
          await record.close('session.resume cwd mismatch')
          throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session cwd does not match: ${params.cwd}`)
        }
        if (closed) {
          releaseMainSession(sid)
          await record.close('connection closed during session.resume')
          throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'connection closed during session.resume')
        }
        sessions.set(sid, record)
        if (persisted.origin !== 'fork') {
          for (const ev of record.agent.session.snapshotEvents()) {
            const rec = pluginRecordOf(ev)
            if (rec?.type !== ADOPT_WORKTREES_RECORD) continue
            const data = rec.data as Partial<HostWorktreeAdoptionGrant> | null | undefined
            if (data && typeof data.previousSessionId === 'string' && data.previousSessionId && Array.isArray(data.branches)) {
              worktreeAdoptionGrants.set(sid, {
                previousSessionId: data.previousSessionId,
                branches: data.branches.filter((b): b is string => typeof b === 'string' && b.length > 0),
              })
            }
          }
        }
        try {
          if (params.role === 'main') assertMainSessionBound(sid, record)
          else if (isWorkerRole(params.role)) assertWorkerSessionBound(sid, record, params.role)
          const configOptions = await record.modelControl.options()
          return { configOptions }
        } catch (error) {
          sessions.delete(sid)
          worktreeAdoptionGrants.delete(sid)
          releaseMainSession(sid)
          await record.close('session.resume option discovery failed')
          throw error
        }
      } finally {
        activating.delete(sid)
      }
    })

    connected.onRequest('session.close', async raw => {
      assertOpen()
      const { sessionId } = raw as BackendToHostRequests['session.close']['params']
      const sid = String(sessionId)
      const record = requireSession(sid)
      try {
        await record.close('Host session closed')
      } catch (error) {
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `session close failed: ${errorChain(error)}`)
      } finally {
        if (sessions.get(sid) === record) {
          sessions.delete(sid)
          releaseMainSession(sid)
          worktreeAdoptionGrants.delete(sid)
        }
      }
      return {}
    })

    connected.onRequest('session.setConfig', async raw => {
      assertOpen()
      const { sessionId, configId, value } = raw as BackendToHostRequests['session.setConfig']['params']
      const record = requireSession(String(sessionId))
      record.assertActive()
      return { configOptions: await record.modelControl.set(configId, value) }
    })

    connected.onRequest('session.prompt', async raw => {
      assertOpen()
      const params = raw as BackendToHostRequests['session.prompt']['params']
      const sid = String(params.sessionId)
      const record = requireSession(sid)
      const isMain = params.role === 'main' || mainSessions.has(sid)
      const workerRole = !isMain && isWorkerRole(params.role) ? params.role : null
      if (isMain) {
        mainSessions.add(sid)
        assertMainSessionBound(sid, record)
      } else if (workerRole) {
        assertWorkerSessionBound(sid, record, workerRole)
      }
      return record.prompt(
        params,
        imagePromptEnabled,
        isMain
          ? () => assertMainSessionBound(sid, record)
          : workerRole
            ? () => assertWorkerSessionBound(sid, record, workerRole)
            : undefined,
      )
    })

    connected.onRequest('session.cancel', async raw => {
      const { sessionId } = raw as BackendToHostRequests['session.cancel']['params']
      sessions.get(String(sessionId))?.cancel()
      return {}
    })

    connected.onRequest('session.steer', async raw => {
      assertOpen()
      const { sessionId, text, source } = raw as BackendToHostRequests['session.steer']['params']
      if (
        typeof sessionId !== 'string'
        || !sessionId
        || sessionId.length > 128
        || typeof text !== 'string'
        || !text.trim()
        || text.length > MAX_STEER_WIRE_CHARS
      ) {
        return { ok: false, reason: 'invalid' as const }
      }
      const parsedSource = parseSteerSource(source, text)
      if (parsedSource === null) return { ok: false, reason: 'failed' as const }
      const record = sessions.get(sessionId)
      const agent = record?.agent ?? ctx.agents.get(SessionId(sessionId))
      if (!agent) return { ok: false, reason: 'missing' as const }
      if (agent.status !== 'running') return { ok: false, reason: 'idle' as const }
      try {
        agent.steer(createUserMessage({
          content: [{ type: 'text', text }],
          source: (parsedSource ?? { kind: 'user' }) as UserMessage['source'],
        }))
        return { ok: true }
      } catch (err) {
        process.stderr.write(`[${name}] could not steer: ${err instanceof Error ? err.message : String(err)}\n`)
        return { ok: false, reason: 'failed' as const }
      }
    })

    connected.onRequest('task.progress', async raw => {
      if (!isProgressRequest(raw) || !('target' in raw)) return null
      const { target } = raw
      if (!target || typeof target !== 'object' || !('provider' in target) || !('model' in target) ||
          typeof target.provider !== 'string' || typeof target.model !== 'string') return null
      const record = sessions.get(raw.sessionId)
      const turn = record?.inflight
      const permit = turn?.progress
      if (!record || !turn || !permit || turn.messageId !== raw.turn) return null
      const active = () => sessions.get(raw.sessionId) === record && record.inflight === turn &&
        !turn.endReason && !!assertRoutingReady().isWorkerBound?.(record.agent, 'task') && permit.allowed(record.agent.model.current())
      try { return await permit.summarize(ctx.llm, raw.events, { provider: target.provider, model: target.model }, active) }
      catch { return null }
    })

    connected.onRequest('session.compact', async raw => {
      assertOpen()
      const { sessionId } = raw as BackendToHostRequests['session.compact']['params']
      const record = requireSession(sessionId)
      record.assertActive()
      assertMainSessionBound(sessionId, record)
      const service = ctx.get('compaction')
      if (!service) throw new Error('Compaction unavailable')
      const result = await service.compactNow(record.agent, AbortSignal.timeout(120_000))
      return { compacted: result !== null }
    })

    connected.onRequest('session.fork', async raw => {
      assertOpen()
      const params = raw as BackendToHostRequests['session.fork']['params']
      return forkSession(ctx, params)
    })

    connected.onRequest('report.status', async raw => {
      assertOpen()
      const { sessionId, reportId, token } = raw as BackendToHostRequests['report.status']['params']
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
        return { status: 'failed' as const }
      }
      try {
        const status = await reports.status(sessionId, String(reportId ?? ''), String(token ?? ''))
        return { status: status ?? 'missing' }
      } catch (err) {
        process.stderr.write(`[${name}] could not handle report.status: ${err instanceof Error ? err.message : String(err)}\n`)
        return { status: 'failed' as const }
      }
    })

    connected.onRequest('routing.bind', async raw => {
      assertOpen()
      const { sessionId } = raw as BackendToHostRequests['routing.bind']['params']
      const sid = typeof sessionId === 'string' ? sessionId : ''
      if (!sid) throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'sessionId is required')
      const record = requireSession(sid)
      record.assertActive()
      mainSessions.add(sid)
      const handlers = assertRoutingReady()
      const bound = handlers.onBind(sid)
      if (!bound || !handlers.isBound(record.agent)) {
        throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, `failed to bind main session to viva-routing: ${sid}`)
      }
      return {}
    })

    connected.onRequest('routing.foreground', async raw => {
      const { sessionId } = raw as BackendToHostRequests['routing.foreground']['params']
      routingHandlers?.onForeground(typeof sessionId === 'string' ? sessionId : null)
      return {}
    })

    connected.onRequest('routing.routeTask', async raw => {
      assertOpen()
      const params = raw as BackendToHostRequests['routing.routeTask']['params']
      if (!routingHandlers) return { ok: false }
      return routingHandlers.onRouteTask(params)
    })
  }

  let quiescing: Promise<void> | undefined
  const quiesce = (): Promise<void> => {
    if (quiescing) return quiescing
    closed = true
    failPluginChannel(new Error('viva-host disposed'))
    const records = [...sessions.values()]
    quiescing = (async () => {
      peer?.close()
      const disposals = await Promise.allSettled(records.map(record => record.close('viva-host disposed')))
      for (const record of records) {
        const sid = String(record.agent.session.id)
        if (sessions.get(sid) === record) {
          sessions.delete(sid)
          releaseMainSession(sid)
          worktreeAdoptionGrants.delete(sid)
        }
      }
      const failures: unknown[] = []
      for (const result of disposals) if (result.status === 'rejected') failures.push(result.reason)
      if (failures.length > 0) {
        throw new AggregateError(failures, `viva-host teardown failed: ${failures.map(errorChain).join('; ')}`)
      }
    })()
    return quiescing
  }

  const onParentDisconnect = () => {
    if (!closed) requestCleanExit(0)
  }
  if (typeof port.on === 'function') {
    port.on('disconnect', onParentDisconnect)
  }

  ctx.effect(() => () => {
    if (typeof port.off === 'function') port.off('disconnect', onParentDisconnect)
    return quiesce()
  }, 'viva-host.connection')

  if (peer) {
    wirePeerHandlers(peer)
    return
  }

  // Return the bootstrap + connection Promise from `apply` so `runCli` does not mark `appReady`
  // or fall off the end of Node's event loop before the ref'd `net.Socket` attaches!
  return (async () => {
    const bootstrap = await awaitHostBootstrap(port)
    if (!bootstrap || closed) {
      failPluginChannel(new Error('DSH was not started by Viva host'))
      return
    }
    try {
      const connected = await connectLocalIpcClient({
        endpoint: bootstrap.endpoint,
        token: bootstrap.token,
        peerOptions: {
          onClose: () => {
            failPluginChannel(new Error('Host IPC closed'))
            if (!closed) requestCleanExit(0)
          },
        },
        onPeer: attached => {
          if (closed) {
            attached.close()
            return
          }
          peer = attached
          wirePeerHandlers(attached)
        },
      })
      if (closed) {
        connected.close()
        return
      }
    } catch (error) {
      failPluginChannel(error instanceof Error ? error : new Error(String(error)))
      process.stderr.write(`[${name}] failed to connect to Viva host IPC: ${error instanceof Error ? error.message : String(error)}\n`)
      requestCleanExit(1)
      throw error
    }
  })()
}
