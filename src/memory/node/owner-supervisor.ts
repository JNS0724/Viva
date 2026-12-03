import { memoryWorkerEnvironment } from './memory-worker-environment.ts'
import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDiagnosticContext, safeDiagnosticEvent, safeDiagnosticReason } from '../../diagnostics/contracts.ts'
import { diagnosticContext, emitDiagnostic } from '../../diagnostics/node/context.ts'
import { memoryOwnerProfile, memoryOwnerState, type HostMemoryApi, type HostMemoryMethod,
  type MemoryOwnerChange, type MemoryOwnerContextUsed, type MemoryOwnerProfile, type MemoryOwnerState } from '../contracts/host.ts'
import { OWNER_RPC_MAX_BUDGET_MS } from '../contracts/owner-rpc.ts'
import { objectOf } from '../contracts/unknown-value.ts'
import type { MemoryComputeTools } from '../contracts/compute.ts'
import type { MemoryCompute } from '../contracts/memory-contract.ts'
import type { MemorySessionKind } from '../contracts/records.ts'
import type { ReadSessionRangeResult } from '../core/ports/notes.ts'
import type { OwnerAdapterApi, OwnerAdapterCaller, OwnerCallOptions } from './owner-adapter.ts'
import { createOwnerRpcPeer } from './owner-rpc-peer.ts'

export type MemoryOwnerEvent = MemoryOwnerState | MemoryOwnerProfile | MemoryOwnerChange | MemoryOwnerContextUsed
export type MemoryOwnerCallbacks = {
  compute?(input: { job: MemoryCompute, tools?: MemoryComputeTools['tools'] }, signal: AbortSignal): Promise<string>
  readSessionRange?(input: { sessionId: string, fromSeq: number, toSeq: number, sessionKind?: MemorySessionKind }, signal: AbortSignal): Promise<ReadSessionRangeResult>
}
type Options = {
  root: string
  hostNamespace?: string
  dailyNotes?: boolean
  automaticSearchBudgetMs?: number
  embedding?: { modelRoot: string, runtimeRoot?: string }
  callbacks?: MemoryOwnerCallbacks
  onStatus?(state: MemoryOwnerState): void
  onEvent?(event: MemoryOwnerEvent): void
  timeoutMs?: number
  heartbeatMs?: number
}
type Instance = {
  child: ChildProcess
  peer: ReturnType<typeof createOwnerRpcPeer>
  exit: Promise<void>
  retire(): Promise<void>
  retiring(): boolean
  ready: Promise<void>
  epoch?: string
}
const STARTUP_BUDGET_MS = process.platform === 'win32' ? 30_000 : 15_000
const HEARTBEAT_INTERVAL_MS = 6_000
const STOP_GRACE_MS = 1_000
const DRAIN_BUDGET_MS = 10_000

function workerEntry() {
  const suffix = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  return fileURLToPath(new URL('./owner-worker' + suffix, import.meta.url))
}

function resolveSettings({ root, hostNamespace, dailyNotes, automaticSearchBudgetMs, embedding }: Options) {
  return { root: path.resolve(root), hostNamespace, dailyNotes,
    ...(automaticSearchBudgetMs !== undefined ? { automaticSearchBudgetMs } : {}),
    ...(embedding ? {
      embedding: { modelRoot: path.resolve(embedding.modelRoot), ...(embedding.runtimeRoot ? { runtimeRoot: path.resolve(embedding.runtimeRoot) } : {}) },
    } : {}) }
}

/** The parent only provides transport and model callbacks. Exactly one confirmed child owns the root. */
export function createMemoryOwnerSupervisor(options: Options) {
  const callbacks = options.callbacks
  const settings = resolveSettings(options)
  const listeners = new Set<(event: MemoryOwnerEvent) => void>()
  let current: Instance | undefined
  let snapshot: MemoryOwnerState | undefined
  let profileSnapshot: MemoryOwnerProfile | undefined
  let closing = false
  let started = false
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let closePromise: Promise<void> | undefined
  let startFailures = 0
  let terminalFailure: Error | undefined
  let previousEpoch: string | undefined
  let preserveActiveTurns = false

  function acceptProfile(next: MemoryOwnerProfile): boolean {
    if (profileSnapshot && profileSnapshot.epoch === next.epoch && next.revision < profileSnapshot.revision) return false
    profileSnapshot = next
    return true
  }

  function publish(event: MemoryOwnerEvent) {
    if (event.type === 'memory_owner_state') {
      snapshot = event
      try { options.onStatus?.(event) } catch { /* Observers must not interrupt supervision. */ }
    } else if (event.type === 'memory_owner_profile') {
      if (!acceptProfile(event)) return
    }
    try { options.onEvent?.(event) } catch { /* Observers must not interrupt supervision. */ }
    for (const listener of listeners) {
      try { listener(event) } catch { /* Observers must not interrupt supervision. */ }
    }
  }

  function scheduleRestart() {
    if (closing || !started || restartTimer || terminalFailure) return
    const delay = Math.min(5_000, 250 * 2 ** Math.min(startFailures, 5))
    emitDiagnostic({ event: 'retry.scheduled', operation: 'memory.owner', stage: 'recovering', reason: 'process_exited',
      identities: { ownerEpoch: previousEpoch }, metrics: { retryDelayMs: delay } })
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      void start().catch(() => {})
    }, delay)
    restartTimer.unref()
  }

  function unavailable(instance: Instance) {
    if (!instance.epoch) return
    previousEpoch = instance.epoch
    if (snapshot?.epoch === instance.epoch && snapshot.state !== 'unavailable') publish({ ...snapshot, state: 'unavailable' })
  }

  let launching: Promise<void> | undefined
  function start(): Promise<void> {
    if (closing) return Promise.reject(new Error('Memory owner supervisor is closed'))
    if (terminalFailure) return Promise.reject(terminalFailure)
    started = true
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = undefined }
    if (launching) return launching
    if (current?.retiring()) return current.exit.then(start)
    if (current) return current.ready
    const operation = (async () => {
      try {
        if (closing) throw new Error('Memory owner supervisor is closed')
        const instance = spawn()
        await instance.ready
      } catch (error) {
        const reason = safeDiagnosticReason(error)
        if (error instanceof Error && ['unknown_version', 'denied', 'invalid_record', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR'].includes(reason)) {
          terminalFailure = error
        }
        emitDiagnostic({ event: 'health', operation: 'memory.owner', stage: 'unavailable', reason })
        startFailures++
        scheduleRestart()
        throw error
      }
    })()
    launching = operation.finally(() => { launching = undefined })
    return launching
  }

  function spawn(): Instance {
    const child = fork(workerEntry(), ['--memory-owner-ipc'], {
      execPath: process.execPath, execArgv: [], windowsHide: true, serialization: 'advanced',
      env: memoryWorkerEnvironment(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    emitDiagnostic({ event: 'process.start', operation: 'memory.owner', stage: previousEpoch ? 'recovering' : 'connecting' })
    let reaped: () => void = () => {}
    const exit = new Promise<void>(resolve => { reaped = resolve })
    let heartbeat: ReturnType<typeof setTimeout> | undefined
    let retiring = false
    const peer = createOwnerRpcPeer({
      send(frame) {
        if (!child.connected || retiring) throw new Error('Memory owner disconnected')
        child.send(frame, error => { if (error) void instance.retire() })
      },
      handle(method, raw, signal) {
        if (retiring || current !== instance) throw new Error('Memory owner generation retired')
        const input = objectOf(raw)
        switch (method) {
          case 'compute':
            if (!callbacks?.compute || !input || !objectOf(input.job)) throw new Error('Memory computation is unavailable')
            return callbacks.compute(input as Parameters<NonNullable<MemoryOwnerCallbacks['compute']>>[0], signal)
          case 'readSessionRange':
            if (!callbacks?.readSessionRange) {
              return { status: 'ok', assistant: '' } satisfies ReadSessionRangeResult
            }
            if (!input
              || typeof input.sessionId !== 'string'
              || typeof input.fromSeq !== 'number'
              || typeof input.toSeq !== 'number') {
              return { status: 'unavailable' } satisfies ReadSessionRangeResult
            }
            const sessionKind = input.sessionKind === 'main' || input.sessionKind === 'task' || input.sessionKind === 'unattended'
              ? input.sessionKind : undefined
            return callbacks.readSessionRange(
              { sessionId: input.sessionId, fromSeq: input.fromSeq, toSeq: input.toSeq, ...(sessionKind ? { sessionKind } : {}) },
              signal,
            )
          default: throw new Error('Unsupported memory owner callback')
        }
      },
      onEvent(raw) {
        if (current !== instance || retiring || !raw || typeof raw !== 'object' || !('type' in raw)) return
        if (raw.type === 'memory_owner_state') {
          const state = memoryOwnerState.safeParse(raw)
          if (!state.success || instance.epoch && instance.epoch !== state.data.epoch) return
          instance.epoch = state.data.epoch
          publish(state.data)
        } else if (raw.type === 'memory_owner_profile') {
          const profile = memoryOwnerProfile.safeParse(raw)
          if (!profile.success || !instance.epoch || instance.epoch !== profile.data.epoch) return
          publish(profile.data)
        } else if ((raw.type === 'memory_owner_context_used' || raw.type === 'memory_owner_change')
          && 'epoch' in raw && instance.epoch && instance.epoch === raw.epoch) publish(raw as MemoryOwnerEvent)
      },
    })
    function pulse() {
      if (closing || retiring || current !== instance) return
      const interval = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS
      heartbeat = setTimeout(async () => {
        try {
          await peer.call('ping', null, { budgetMs: interval })
          startFailures = 0
          pulse()
        } catch (error) {
          emitDiagnostic({ event: 'health', operation: 'memory.owner', stage: 'unavailable', reason: safeDiagnosticReason(error),
            identities: { ownerEpoch: instance.epoch } })
          void instance.retire()
        }
      }, interval)
      heartbeat.unref()
    }
    async function retire() {
      if (!retiring) {
        retiring = true
        clearTimeout(heartbeat)
        unavailable(instance)
        if (child.pid !== undefined) {
          try { child.kill('SIGKILL') } catch { /* The OS still owns the exit notification. */ }
        }
      }
      await exit
    }
    const instance: Instance = {
      child, peer, exit, retire, retiring: () => retiring,
      ready: Promise.resolve().then(async () => {
        try {
          await peer.call('boot', { ...settings, preserveActiveTurns }, { budgetMs: options.timeoutMs ?? STARTUP_BUDGET_MS })
          pulse()
        } catch (error) { await retire(); throw error }
      }),
    }
    current = instance
    child.on('message', frame => {
      if (retiring || peer.receive(frame)) return
      const message = objectOf(frame)
      if (message?.type !== 'memory_owner_diagnostic' || typeof message.epoch !== 'string' || instance.epoch && message.epoch !== instance.epoch) return
      const event = safeDiagnosticEvent(message.event)
      if (event) emitDiagnostic(event, parseDiagnosticContext(message.context))
    })
    child.once('disconnect', () => { void retire() })
    child.on('error', () => { void retire() })
    child.once('close', () => {
      clearTimeout(heartbeat)
      if (current === instance) {
        unavailable(instance)
        current = undefined
      }
      // The terminal event follows confirmed OS exit. Host read slots can now be released safely.
      peer.close()
      if (instance.epoch && !closing) startFailures++
      emitDiagnostic({ event: 'process.exit', operation: 'memory.owner',
        reason: closing ? 'normal' : 'process_exited', identities: { ownerEpoch: instance.epoch } })
      reaped()
      if (!launching) scheduleRestart()
    })
    return instance
  }

  function openPeer() {
    if (closing || !current || !snapshot || snapshot.state === 'unavailable' || snapshot.epoch !== current.epoch) throw new Error('Memory owner is unavailable')
    return current
  }

  async function callCurrent<T>(method: string, input: unknown, optionsForCall?: OwnerCallOptions) {
    const instance = openPeer()
    const value = await instance.peer.call<T>(method, input, optionsForCall)
    if (openPeer() !== instance) throw new Error('Memory owner generation retired')
    return value
  }

  const callAdapter: OwnerAdapterCaller['callAdapter'] = <M extends keyof OwnerAdapterApi>(
    method: M, args: Parameters<OwnerAdapterApi[M]>, optionsForCall?: OwnerCallOptions,
  ) => {
    if (current && !current.retiring() && !closing) preserveActiveTurns = true
    return callCurrent<Awaited<ReturnType<OwnerAdapterApi[M]>>>('adapter', { method, args }, optionsForCall)
  }

  function callHost<M extends HostMemoryMethod>(method: M, input: HostMemoryApi[M]['input'], optionsForCall?: OwnerCallOptions) {
    return callCurrent<HostMemoryApi[M]['output']>('host', { method, input, diagnostics: diagnosticContext(), deadlineAt: optionsForCall?.deadlineAt }, optionsForCall)
  }

  async function shutdown() {
    closing = true
    clearTimeout(restartTimer)
    const instance = current
    if (!instance) return
    unavailable(instance)
    try {
      await instance.peer.call('shutdown', null, { budgetMs: STOP_GRACE_MS })
    } catch { /* SQLite releases its lock on process exit even if graceful shutdown is blocked. */ }
    await instance.retire()
  }

  return {
    start, close: () => closePromise ??= shutdown(), callHost, callAdapter,
    async adapterExited() {
      const instance = current
      // A dsh exit can fall between two owner processes. The next boot must
      // retire persisted turns even when there was no live child to notify.
      preserveActiveTurns = false
      if (!instance || instance.retiring() || closing) return
      await instance.ready
      if (current === instance && !closing && !instance.retiring()) await instance.peer.call('adapterExited', {}, { budgetMs: DRAIN_BUDGET_MS })
    },
    subscribe(listener: (event: MemoryOwnerEvent) => void) {
      listeners.add(listener)
      if (snapshot?.state === 'ready' && profileSnapshot && profileSnapshot.epoch === snapshot.epoch) {
        listener({ ...snapshot, state: 'recovering' })
        listener(profileSnapshot)
        listener(snapshot)
      } else {
        if (snapshot) listener(snapshot)
        if (profileSnapshot && (!snapshot || profileSnapshot.epoch === snapshot.epoch)) listener(profileSnapshot)
      }
      return () => { listeners.delete(listener) }
    },
    status: () => terminalFailure ? 'unavailable' as const : snapshot?.state ?? 'recovering',
    epoch: () => snapshot?.epoch,
    pid: () => current?.child.pid,
    state: () => snapshot,
    profile: () => profileSnapshot,
  }
}

export type MemoryOwnerSupervisor = ReturnType<typeof createMemoryOwnerSupervisor>
