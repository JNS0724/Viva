import { randomUUID } from 'node:crypto'
import { diagnosticPort } from '../diagnostics/node/context.ts'
import { beginDiagnosticOperation } from '../diagnostics/operation.ts'
import type { ConversationContext } from '../shared/conversation-context.ts'
import { HostRpcError, type DshSessionRole, type HostPromptBlock, type HostStopReason } from '../shared/dsh-host-protocol.ts'
import { STOP_GRACE_MS, stopInTime } from './stop-in-time.ts'

export interface DshPromptConnection {
  prompt(params: { sessionId: string, blocks: readonly HostPromptBlock[], role?: DshSessionRole }): Promise<{ stopReason: HostStopReason, finalReply?: boolean }>
  cancel(params: { sessionId: string }): Promise<unknown>
}

export interface DshPromptResponse {
  stopReason: HostStopReason
  unconfirmed?: boolean
}

interface Operation {
  id: string
  released: boolean
  foreground: boolean
  prompting: boolean
  cancelling?: boolean
  nativeConfirmed: boolean
  context: ConversationContext | null
  openStreamKeys: Set<string>
  observation: ReturnType<typeof beginDiagnosticOperation>
  firstResponse: boolean
  onPreDispatchCancelled?: () => void
  settledPromise: Promise<boolean>
  resolveSettled: (nativeConfirmed: boolean) => void
}

const ownField = (value: unknown, key: string): unknown => value && typeof value === 'object'
  ? Object.getOwnPropertyDescriptor(value, key)?.value
  : undefined

function isHostSettledPromptError(error: unknown): boolean {
  if (!(error instanceof HostRpcError)) return false
  return Boolean(error.data && typeof error.data === 'object' && (error.data as { settled?: unknown }).settled === true)
}

// Observe only normalized output that is forwarded to the conversation, including a recovered final reply.
function hasAssistantContent(update: unknown): boolean {
  if (ownField(update, 'sessionUpdate') !== 'viva_stream') return false
  const hasText = (block: unknown, typeField: string) => {
    const type = ownField(block, typeField)
    const text = ownField(block, 'text')
    return (type === 'text' || type === 'reasoning') && typeof text === 'string' && text.length > 0
  }
  const kind = ownField(update, 'kind')
  if (kind === 'delta' || kind === 'block') return hasText(update, 'blockType')
  if (kind !== 'settle') return false
  const blocks = ownField(update, 'blocks')
  return Array.isArray(blocks) && blocks.some(block => hasText(block, 'type'))
}

/** Owns native prompt identities and single-channel stream forwarding, never TaskRuntime admission/status or process lifetime. */
export function createDshOperations({ connection, cancelPermissions, streamUpdate }: {
  connection: () => DshPromptConnection
  cancelPermissions: (sessionId: string) => void
  streamUpdate: (sessionId: string, update: unknown, context: ConversationContext | null) => void
}) {
  const running = new Map<string | null, Operation>()
  const brokenStops = new Set<string>()
  let closed = false
  const current = (id: string | null, operation: Operation) => running.get(id) === operation && !operation.released

  function closeOpenStreams(sessionId: string, operation: Operation) {
    if (operation.openStreamKeys.size === 0) return
    const keys = [...operation.openStreamKeys]
    operation.openStreamKeys.clear()
    for (const key of keys) {
      streamUpdate(sessionId, { sessionUpdate: 'viva_stream', key, kind: 'settle', blocks: [] }, operation.context)
    }
  }

  async function run({ sessionId, prompt, role, context = null, userTurn = false, prepare, held, beforeSend, onStart, onEnd, onError, onCancelled, onLateSettled }: {
    sessionId: string | null
    prompt: readonly HostPromptBlock[]
    role?: DshSessionRole
    context?: ConversationContext | null
    userTurn?: boolean
    prepare?: () => Promise<void>
    held?: () => boolean
    beforeSend?: () => void
    onStart?: () => void
    onEnd: (response: DshPromptResponse, finalReply?: boolean) => void
    onError: (error: unknown) => void
    onCancelled?: () => void
    onLateSettled?: () => void
  }) {
    if (closed) { onCancelled?.(); return }
    let settled = false
    let cancelledNotified = false
    const notifyPreDispatchCancelled = () => {
      if (settled || cancelledNotified) return
      cancelledNotified = true
      onCancelled?.()
    }
    const id = randomUUID()
    let resolveSettled!: (nativeConfirmed: boolean) => void
    const settledPromise = new Promise<boolean>(resolve => { resolveSettled = resolve })
    let nativeConfirmed = false
    const operation: Operation = {
      id,
      released: false,
      prompting: false,
      nativeConfirmed: false,
      context: context ? { ...context } : null,
      foreground: userTurn,
      openStreamKeys: new Set(),
      firstResponse: false,
      onPreDispatchCancelled: notifyPreDispatchCancelled,
      settledPromise,
      resolveSettled,
      observation: beginDiagnosticOperation(diagnosticPort, 'conversation.send', {
        stage: 'queued',
        identities: { operationId: id, sessionId, conversationId: context?.conversationId },
      }),
    }
    running.set(sessionId, operation)
    let outcome: 'completed' | 'cancelled' = 'cancelled'
    try {
      if (!sessionId) throw new Error('no session is open')
      if (prepare) await prepare()
      operation.observation.progress({ stage: 'injected' })
      if (!current(sessionId, operation) || closed) { notifyPreDispatchCancelled(); return }
      if (held && !held()) {
        settled = true
        onEnd({ stopReason: 'cancelled' })
        return
      }
      beforeSend?.()
      operation.prompting = true
      operation.observation.progress({ stage: 'sending' })
      const sent = connection().prompt({ sessionId, blocks: prompt, ...(role ? { role } : {}) })
      onStart?.()
      const reply = await sent
      if (!closed) {
        nativeConfirmed = true
        operation.nativeConfirmed = true
        if (sessionId) brokenStops.delete(sessionId)
      }
      const stopReason: HostStopReason = operation.cancelling ? 'cancelled' : reply.stopReason
      outcome = stopReason === 'cancelled' ? 'cancelled' : 'completed'
      if (!current(sessionId, operation) || closed) {
        if (!closed && operation.released) onLateSettled?.()
        return
      }
      closeOpenStreams(sessionId, operation)
      settled = true
      onEnd({ stopReason }, operation.cancelling ? false : reply.finalReply)
    } catch (error) {
      operation.observation.fail(error)
      const hostSettled = !closed && isHostSettledPromptError(error)
      if (hostSettled) {
        nativeConfirmed = true
        operation.nativeConfirmed = true
        if (sessionId) brokenStops.delete(sessionId)
      }
      if (!current(sessionId, operation)) {
        if (!operation.prompting) {
          notifyPreDispatchCancelled()
        } else if (hostSettled && operation.released) {
          onLateSettled?.()
        } else if (!hostSettled && sessionId && operation.cancelling && !closed) {
          brokenStops.add(sessionId)
        }
        return
      }
      if (sessionId) closeOpenStreams(sessionId, operation)
      settled = true
      if (operation.cancelling) {
        if (hostSettled) {
          onEnd({ stopReason: 'cancelled' })
        } else {
          if (sessionId) brokenStops.add(sessionId)
          onEnd({ stopReason: 'cancelled', unconfirmed: true })
        }
      }
      else onError(error)
    } finally {
      if (!settled && !operation.prompting) notifyPreDispatchCancelled()
      const late = operation.prompting && operation.released
      operation.observation.end(late ? 'late_completed' : outcome, { stage: 'settled', ...(late ? { reason: 'late' as const } : {}) })
      if (running.get(sessionId) === operation) running.delete(sessionId)
      operation.resolveSettled(nativeConfirmed)
    }
  }

  function cancelPreparing(sessionId: string, onCancelled: () => void): boolean {
    const operation = running.get(sessionId)
    if (!operation || operation.released || operation.prompting) return false
    operation.released = true
    operation.observation.progress({ stage: 'paused', reason: 'aborted' })
    closeOpenStreams(sessionId, operation)
    operation.onPreDispatchCancelled?.()
    onCancelled()
    return true
  }

  async function cancelInTime(sessionId: string, onForced: () => void, options: {
    onRequested?: () => void
    onPreparingCancelled?: () => void
    graceMs?: number
  } = {}) {
    const operation = running.get(sessionId)
    if (!operation || operation.released) return false
    if (operation.cancelling) return true
    operation.cancelling = true
    cancelPermissions(sessionId)
    options.onRequested?.()
    if (cancelPreparing(sessionId, options.onPreparingCancelled ?? onForced)) return true
    await stopInTime({
      cancel: async () => { await connection().cancel({ sessionId }) },
      stillRunning: () => current(sessionId, operation) && !closed,
      graceMs: options.graceMs,
      giveUp: () => {
        operation.observation.progress({ stage: 'waiting', reason: 'timeout' })
        closeOpenStreams(sessionId, operation)
        onForced()
        operation.released = true
      },
    })
    return true
  }

  async function cancelConfirmed(
    sessionId: string,
    onForced: () => void,
    options: { graceMs?: number } = {},
  ): Promise<{ ok: boolean, confirmed: boolean }> {
    const operation = running.get(sessionId)
    if (!operation) {
      return brokenStops.has(sessionId) ? { ok: true, confirmed: false } : { ok: false, confirmed: false }
    }
    const wasCancelling = Boolean(operation.cancelling)
    operation.cancelling = true
    cancelPermissions(sessionId)
    if (!operation.released && cancelPreparing(sessionId, onForced)) {
      brokenStops.delete(sessionId)
      return { ok: true, confirmed: true }
    }

    const graceMs = options.graceMs ?? STOP_GRACE_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), graceMs)
      timer.unref?.()
    })

    try {
      let cancelError: unknown
      let notifyCancelError!: () => void
      const cancelRejected = new Promise<'cancel_error'>(resolve => {
        notifyCancelError = () => resolve('cancel_error')
      })
      void Promise.resolve().then(() => connection().cancel({ sessionId })).catch(err => {
        cancelError = err
        notifyCancelError()
      })

      const settledOutcome = operation.settledPromise.then((confirmed): 'confirmed' | 'unconfirmed' =>
        confirmed ? 'confirmed' : 'unconfirmed',
      )

      const outcome = await Promise.race([settledOutcome, cancelRejected, timeoutPromise])
      if (operation.nativeConfirmed || outcome === 'confirmed') {
        brokenStops.delete(sessionId)
        return { ok: true, confirmed: true }
      }
      if (outcome === 'cancel_error') {
        throw cancelError
      }
      if (current(sessionId, operation) && !closed) {
        operation.observation.progress({ stage: 'waiting', reason: 'timeout' })
        closeOpenStreams(sessionId, operation)
        onForced()
        operation.released = true
      }
      return { ok: true, confirmed: false }
    } catch (error) {
      if (!wasCancelling && current(sessionId, operation) && !closed) {
        operation.cancelling = false
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  return {
    run,
    cancelInTime,
    cancelConfirmed,
    cancelPreparing,
    has: (id: string | null) => running.has(id),
    isReleased: (id: string) => running.get(id)?.released ?? false,
    isStopUnconfirmed: (id: string) => brokenStops.has(id) || Boolean(running.get(id)?.released && running.get(id)?.cancelling),
    clearStopUnconfirmed: (id: string) => { brokenStops.delete(id) },
    context: (id: string) => { const context = running.get(id)?.context; return context ? { ...context } : null },
    turn(id: string) {
      const operation = running.get(id)
      return operation && !operation.released && !operation.cancelling ? operation.id : undefined
    },
    userTurn(id: string) {
      const operation = running.get(id)
      return operation?.foreground && !operation.released ? operation.id : undefined
    },
    endUserTurn(id: string) {
      const operation = running.get(id)
      if (operation) operation.foreground = false
    },
    forwardStream(id: string, update: unknown) {
      const operation = running.get(id)
      if (!operation || operation.released) return
      const sessionUpdate = ownField(update, 'sessionUpdate')
      const streamKey = ownField(update, 'key')
      const kind = ownField(update, 'kind')
      if (sessionUpdate === 'viva_stream' && typeof streamKey === 'string') {
        if (kind === 'start') {
          operation.openStreamKeys.add(streamKey)
          return
        }
        if (kind === 'settle') {
          operation.openStreamKeys.delete(streamKey)
        } else if (!operation.openStreamKeys.has(streamKey)) {
          return
        }
      }
      try {
        if (!operation.firstResponse && hasAssistantContent(update)) {
          operation.firstResponse = true
          operation.observation.progress({ stage: 'first-response' })
        }
      } catch { /* Diagnostic inspection cannot intercept a stream update. */ }
      streamUpdate(id, update, operation.context)
    },
    count: (include: (id: string) => boolean) => [...running].filter(([id, operation]) => id !== null && !operation.released && include(id)).length,
    dispose() {
      if (closed) return
      closed = true
      for (const [id, operation] of running.entries()) {
        if (id) closeOpenStreams(id, operation)
        operation.released = true
        operation.observation.progress({ stage: 'closed', reason: 'process_exited' })
        operation.resolveSettled(false)
      }
      running.clear()
      brokenStops.clear()
    },
  }
}

export type DshOperations = ReturnType<typeof createDshOperations>
