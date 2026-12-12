import type { SessionWaits } from '../shared/ipc-results.ts'
import { diagnosticHub } from '../diagnostics/node/hub.ts'
import { emitDiagnostic, withOperation } from '../diagnostics/node/context.ts'
import { safeDiagnosticReason } from '../diagnostics/contracts.ts'
import { parseDiagnosticHealth } from '../diagnostics/health.ts'
import type { ConversationContext } from '../shared/conversation-context.ts'
import { objectOf } from '../shared/unknown-value.ts'
import { t } from '../shared/i18n/translate.ts'
import { browserRequestOf } from '../shared/browser-tool.ts'
import type { createBrowserDesk } from './browser-runtime.ts'
import { checkImages, type ImageRef } from '../shared/images.ts'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { McpServerEntry } from '../shared/mcp-channel.ts'
import {
  type BackendToHostRequests,
  type HostConfigOption,
  type HostPromptBlock,
  type HostTaskRouteRequest,
  type HostTaskRouteResponse,
  type HostToBackendNotifications,
  type HostToBackendRequests,
} from '../shared/dsh-host-protocol.ts'
import { HOST_BOOTSTRAP_REPLY_TYPE, isHostBootstrapRequest } from '../shared/node/dsh-host-bootstrap.ts'
import { createLocalIpcServer, type LocalIpcServer, type RpcPeer } from '../shared/node/dsh-ipc-transport.ts'
import { createMcpDesk } from './mcp-desk.ts'
import { dshLaunch } from './config.ts'
import { launchMessage } from './dsh-launch.ts'
import { createPermissionBroker } from './permission-broker.ts'
import { createConfigDesk } from './config-channel.ts'
import { interjection, NO_PLUGIN, type ReportState } from '../shared/steer.ts'
import type { SteerResult } from '../shared/agent-info.ts'
import { createRemoteMemoryChannel } from './remote-memory-channel.ts'
import { withRequestSource } from '../shared/request-routing/header.ts'
import { withTaskRequestSource } from '../shared/request-routing/task-header.ts'
import { withProvenanceHeader, wrapRawWithProvenance, type SteerMessageSource } from '../shared/request-routing/provenance.ts'

export type RoutingHandlers = Pick<import('./request-runtime.ts').RequestRuntime, 'receive' | 'decide' | 'fail' | 'endTurn'> & {
  workList?: (params: { sessionId: string }) => HostToBackendRequests['routing.workList']['result'] | Promise<HostToBackendRequests['routing.workList']['result']>
}
import { createTasksDesk, type TaskAct, type TaskRead } from './tasks-channel.ts'
import { createHistoryDesk, type HistoryRead, type HistorySearch } from './history-channel.ts'
import { createPluginsDesk, type PluginsOp, type PluginsResult } from './plugins-channel.ts'
import { createQuestionDesk } from './question-channel.ts'
import { ResumeError, resumeReason } from './resume-failure.ts'
import { ForegroundRequestRetired } from './main-session-coordinator.ts'
import { createDshOperations } from './dsh-operations.ts'
import { createDshTaskSessions, type TaskPromptImage } from './dsh-task-sessions.ts'
import { createFreshSessions } from './fresh-sessions.ts'
import { sessionTiming, type SessionTiming } from './session-timing.ts'
import { describeConfig, describeError } from './session-info.ts'
import { parseModelValue } from './model-providers.ts'
import { createToolBudgetWatchdog } from './tool-budget-watchdog.ts'

const STDERR_TAIL_LIMIT = 4000
export const switchingMessage = () => t('session.switching')
const SHUTDOWN_GRACE_MS = 1500
const STARTUP_CONNECT_TIMEOUT_MS = 15_000
const BIND_TIMEOUT_MS = 3_000
const TASK_ROUTE_TIMEOUT_MS = 1_500
const STEER_TIMEOUT_MS = 5_000
const FORK_TIMEOUT_MS = 30_000

const noImagesMessage = () => t('main.acp-bridge.this.model.cannot.read.images.among.deepseek')
const stoppedMessage = () => t('main.acp-bridge.stopped.a.command.started.earlier.did.not')
const NO_MCP = (): McpServerEntry[] => []

type ConfigOption = HostConfigOption
type Emit = (event: { type: string, [field: string]: unknown }) => void

function opened(id: string | null): string {
  if (!id) throw new Error('no session is open')
  return id
}

function launchError(err: NodeJS.ErrnoException, { command, nodeBin, cwd }: { command: string, nodeBin: string, cwd: string }) {
  if (err.code !== 'ENOENT') return t('main.acp-bridge.could.not.start.dsh', { message: err.message })
  if (!fs.existsSync(cwd)) return t('main.acp-bridge.working.directory.does.not.exist', { cwd })
  return command === nodeBin
    ? t('main.acp-bridge.node.js.not.found.dsh.requires.node', { nodeBin })
    : t('main.acp-bridge.dsh.not.found', { command })
}

const isRunning = (target: Pick<ChildProcess, 'exitCode' | 'signalCode'>) => (target.exitCode ?? target.signalCode ?? null) === null

function imageToBlock(image: TaskPromptImage): HostPromptBlock {
  return {
    type: 'image',
    mimeType: image.mimeType,
    ...(image.path ? { path: image.path } : {}),
    ...(image.data ? { data: image.data } : {}),
  }
}

/**
 * Drives `dsh --profile <profile>` over Viva's private authenticated `node:net` single-channel host RPC
 * (`plugins/host` + `src/shared/node/dsh-ipc-transport.ts`).
 * - Leaves child `stdin` / `stdout` unused so accidental plugin stdout output can never corrupt transport framing.
 * - Eliminates dual-channel ACP / `assistant-stream` reconciliation: `viva_stream`, `tool_call`, `usage_update`,
 *   `report.event`, `permission.request`, and `routing.decide` share one ordered, backpressure-aware JSON-RPC stream.
 */
export function createDshBridge({
  dshBin,
  nodeBin = 'node',
  profile,
  overlay = null as string | null,
  cwd,
  env = process.env,
  emit,
  spawnFn = spawn,
  ipcFactory = createLocalIpcServer,
  mcpServers = NO_MCP,
  browser = null,
  onExit = null as ((exit: { code: number | null, signal: string | null, message: string }) => void) | null,
  platform = process.platform,
  configActions = null as Parameters<typeof createConfigDesk>[0]['actions'] | null,
  taskRead = null,
  taskAct = null,
  historySearch = null,
  historyRead = null,
  prewarmSessions = false,
  onTiming,
  conversationContext,
  topicOfConversation,
  launch = null as object | null,
  routing,
  onQuestionAnswer,
  admitTaskWaitResume: _admitTaskWaitResume,
  onSessionCreated,
  projectMatches,
  readyMemory,
  memoryStateChanged,
  memoryNotice,
  allowGeneralQuestion,
}: {
  dshBin: string
  nodeBin?: string
  profile: string
  launch?: object | null
  overlay?: string | null
  cwd: string
  env?: NodeJS.ProcessEnv
  emit: Emit
  spawnFn?: typeof spawn
  ipcFactory?: typeof createLocalIpcServer
  mcpServers?: () => McpServerEntry[]
  browser?: ReturnType<typeof createBrowserDesk> | null
  onExit?: ((exit: { code: number | null, signal: string | null, message: string }) => void) | null
  platform?: string
  configActions?: Parameters<typeof createConfigDesk>[0]['actions'] | null
  taskRead?: TaskRead | null
  taskAct?: TaskAct | null
  historySearch?: HistorySearch | null
  historyRead?: HistoryRead | null
  prewarmSessions?: boolean
  onTiming?: (sample: SessionTiming) => void
  conversationContext?: (sessionId: string) => ConversationContext | null
  topicOfConversation?: (conversationId: string, sessionId: string | null) => string | null
  allowGeneralQuestion?: (
    session: string,
    turn: string | undefined,
    questions: readonly import('./question-channel.ts').Question[],
    stillWaiting: () => boolean,
    phase?: 'show' | 'check',
  ) => import('./question-channel.ts').QuestionAdmission | Promise<import('./question-channel.ts').QuestionAdmission>
  readyMemory?: () => void
  memoryNotice?: (notice: import('../memory/contracts/host.ts').MemoryOwnerChange) => void
  memoryStateChanged?: (state: import('../memory/contracts/host.ts').MemoryOwnerState) => void
  onSessionCreated?: (id: string, cwd: string) => void
  projectMatches?: (id: string, cwd: string) => boolean
  onQuestionAnswer?: Parameters<typeof createQuestionDesk>[0]['onAnswer']
  admitTaskWaitResume?: (kind: 'permission' | 'answer', id: string) => boolean
  routing: RoutingHandlers
}) {
  const broker = createPermissionBroker()
  let child: ChildProcess | null = null
  let ipcServer: LocalIpcServer | null = null
  let peer: RpcPeer | null = null
  let wiredPeer: RpcPeer | null = null
  let diagnostics: ReturnType<NonNullable<ReturnType<typeof diagnosticHub>>['attach']> | undefined
  let diagnosticPeerReady = false
  const MAX_PENDING_PLUGIN_MESSAGES = 256
  const pendingToPlugins: Array<{ message: object, settled?: (error?: Error | null) => void }> = []

  const failPendingToPlugins = (reason: Error) => {
    for (const item of pendingToPlugins.splice(0, pendingToPlugins.length)) {
      if (item.settled) queueMicrotask(() => item.settled?.(reason))
    }
  }
  let sessionId: string | null = null
  let sessionCwd = cwd
  let canResume = false
  let seesImages = false
  let stderrTail = ''
  let disposed = false
  let switching = false
  const closing = new Map<string, Promise<unknown>>()
  const failedCloses = new Set<string>()
  let recoveryRequired = false
  let sessionEpoch = new AbortController()

  const resetSessionEpoch = () => {
    sessionEpoch.abort(new Error('session switched'))
    sessionEpoch = new AbortController()
  }

  const toolWatchdog = createToolBudgetWatchdog({
    currentTurn: id => id === sessionId ? operations.turn(id) : undefined,
    onStuck: id => { if (id === sessionId) void cancel() },
  })

  const toPluginsStrict = (message: object) => {
    if (disposed || !peer?.isConnected()) {
      throw new Error('dsh plugin channel disconnected')
    }
    peer.notify('plugin.message', message)
  }
  const toPlugins = (message: object, settled?: (error?: Error | null) => void) => {
    if (disposed) {
      if (settled) queueMicrotask(() => settled(new Error('Diagnostic child disconnected')))
      return
    }
    if (peer?.isConnected()) {
      try {
        peer.notify('plugin.message', message, settled)
      } catch (err) {
        if (settled) queueMicrotask(() => settled(err instanceof Error ? err : new Error(String(err))))
      }
      return
    }
    if (ipcServer && !peer) {
      if (pendingToPlugins.length >= MAX_PENDING_PLUGIN_MESSAGES) {
        if (settled) queueMicrotask(() => settled(new Error('Host IPC startup buffer full')))
        return
      }
      pendingToPlugins.push({ message, ...(settled ? { settled } : {}) })
      return
    }
    if (settled) queueMicrotask(() => settled(new Error('Diagnostic child disconnected')))
  }

  const taskOf = (id: string) => taskSessions.taskOf(id)
  const isTask = (id: string | null) => id !== null && taskSessions.has(id)
  const scoped = (context: ConversationContext | null | undefined) => context ? { context } : {}
  const contextFor = (id: string | null) => id ? conversationContext?.(id) ?? null : null
  const requestContext = conversationContext ? (id: string) => operations.turn(id) ? operations.context(id) : null : undefined
  let currentProfileDeletionGen: number | undefined
  let currentMemoryOwnerPid: number | null = null

  const questions = createQuestionDesk({
    send: toPlugins,
    emit,
    sessionId: () => sessionId,
    taskOf,
    conversationContext: requestContext,
    onAnswer: onQuestionAnswer,
    profileDeletionGen: () => currentProfileDeletionGen,
    allowGeneralQuestion: async (session, cards, waiting, phase) => {
      if (taskSessions.isUnattended(session)) return false
      if (!allowGeneralQuestion) return true
      const operation = operations.turn(session)
      if (!operation) return false
      const stillWaiting = () => waiting() && !disposed && operations.turn(session) === operation
      const result = allowGeneralQuestion(session, operation, cards, stillWaiting, phase)
      const bound = (allowed: import('./question-channel.ts').QuestionAdmission) => allowed === false
        ? false
        : () => stillWaiting() && (typeof allowed !== 'function' || allowed())
      return typeof result === 'object' ? result.then(bound) : bound(result)
    },
  })

  const config = configActions ? createConfigDesk({ send: toPlugins, emit, sessionId: () => sessionId, actions: configActions, conversationContext: requestContext }) : null
  const pluginsDesk = createPluginsDesk({ send: toPluginsStrict })
  const mcpDesk = createMcpDesk({ send: toPlugins, servers: mcpServers, onStatus: mcp => emit({ type: 'mcp_status', mcp }) })
  const activeToolSession = (id: string) => (id === sessionId && !recoveryRequired) || taskSessions.has(id)
  const tasksDesk = createTasksDesk({ send: toPlugins, read: taskRead, act: taskAct, authorized: activeToolSession })
  const historyDesk = createHistoryDesk({ send: toPlugins, search: historySearch, read: historyRead, authorized: activeToolSession })

  const ownerChannel = createRemoteMemoryChannel({
    send: toPluginsStrict,
    onReady: readyMemory,
    onChanged: state => {
      if (state.state === 'unavailable') currentProfileDeletionGen = undefined
      else if (state.profileDeletionGen !== undefined) currentProfileDeletionGen = state.profileDeletionGen
      currentMemoryOwnerPid = state.state === 'unavailable' ? null : (state.pid ?? currentMemoryOwnerPid)
      memoryStateChanged?.(state)
    },
    onNotice: memoryNotice,
  })
  const memory = {
    call: ownerChannel.call,
    state: ownerChannel.state,
    readBatch: ownerChannel.readBatch,
    ready: ownerChannel.ready,
    waitReady: ownerChannel.waitReady,
    receive: ownerChannel.receive,
  }

  function livePeer(): RpcPeer {
    if (!peer || !peer.isConnected()) throw new Error('dsh is not started')
    return peer
  }

  function callHost<M extends keyof BackendToHostRequests>(
    method: M,
    params: BackendToHostRequests[M]['params'],
    options?: { timeoutMs?: number, signal?: AbortSignal },
  ): Promise<BackendToHostRequests[M]['result']> {
    return livePeer().request<BackendToHostRequests[M]['result']>(method, params, options)
  }

  function noteForeground(nextSessionId: string | null) {
    if (!peer?.isConnected()) return
    void peer.request('routing.foreground', { sessionId: nextSessionId }, { timeoutMs: BIND_TIMEOUT_MS }).catch(() => {})
  }

  function bindMain(targetSessionId: string): Promise<void> {
    const reqId = randomUUID()
    return withOperation('task.route', async () => {
      try {
        await callHost('routing.bind', { sessionId: targetSessionId }, { timeoutMs: BIND_TIMEOUT_MS })
      } catch (err) {
        if (err instanceof Error && /timed out/i.test(err.message)) {
          emitDiagnostic({
            event: 'operation.progress',
            operation: 'task.route',
            stage: 'unavailable',
            reason: 'timeout',
            identities: { requestId: reqId, sessionId: targetSessionId },
          })
        }
        throw new Error(t('main.routing-channel.not.bound'), { cause: err })
      }
    }, { stage: 'connecting', identities: { requestId: reqId, sessionId: targetSessionId } })
  }

  async function routeTaskModel(request: HostTaskRouteRequest): Promise<HostTaskRouteResponse> {
    if (!peer?.isConnected()) return { ok: false }
    try {
      return await callHost('routing.routeTask', request, { timeoutMs: TASK_ROUTE_TIMEOUT_MS })
    } catch {
      return { ok: false }
    }
  }

  async function steerSession(
    targetSessionId: string,
    text: string,
    source?: SteerMessageSource,
    signal?: AbortSignal,
  ): Promise<SteerResult> {
    if (!targetSessionId || !peer?.isConnected()) return { ok: false, reason: NO_PLUGIN }
    try {
      const reply = await callHost(
        'session.steer',
        { sessionId: targetSessionId, text, ...(source ? { source: source as Readonly<Record<string, unknown>> } : {}) },
        { timeoutMs: STEER_TIMEOUT_MS, signal },
      )
      if (reply.ok) return { ok: true }
      const reason = typeof reply.reason === 'string' ? reply.reason : NO_PLUGIN
      return { ok: false, reason, ...(reason === 'missing' ? { delivery: 'not-sent' as const } : {}) }
    } catch {
      return { ok: false, reason: NO_PLUGIN }
    }
  }

  const asRequest = (words: string, session: string, kind: 'prompt' | 'interjection', sourceId?: string, sourceText = words, images?: readonly ImageRef[], turnId?: string | null) => {
    const context = contextFor(session)
    const requestId = randomUUID()
    const request = { id: requestId, sessionId: session, turnId: turnId ?? null, conversationId: context?.conversationId ?? null, cwd: sessionCwd, kind, sourceId, ...(images?.length ? { images } : {}) }
    return { requestId, ...withRequestSource(words, requestId, sourceText), register: () => routing.receive(request) }
  }

  const hostConnection = {
    prompt: ({ sessionId: sid, blocks, role }: { sessionId: string, blocks: readonly HostPromptBlock[], role?: import('../shared/dsh-host-protocol.ts').DshSessionRole }) =>
      callHost('session.prompt', { sessionId: sid, blocks, ...(role ? { role } : {}) }),
    cancel: ({ sessionId: sid }: { sessionId: string }) =>
      callHost('session.cancel', { sessionId: sid }),
    closeSession: ({ sessionId: sid }: { sessionId: string }) =>
      callHost('session.close', { sessionId: sid }),
    setSessionConfigOption: ({ sessionId: sid, configId, value }: { sessionId: string, configId: string, value: string | boolean }) =>
      callHost('session.setConfig', { sessionId: sid, configId, value }),
  }

  const operations = createDshOperations({
    connection: () => hostConnection,
    cancelPermissions: id => broker.cancelAll(id),
    streamUpdate: (id, update, context) => {
      if (taskSessions.has(id)) emit({ type: 'task_update', taskId: id, update })
      else if (id === sessionId) emit({ type: 'update', sessionId: id, update, ...scoped(context) })
    },
  })

  function presentPermission(params: HostToBackendRequests['permission.request']['params'], signal?: AbortSignal) {
    if (signal?.aborted) return Promise.resolve({ outcome: { outcome: 'cancelled' as const } })
    const { sessionId, toolCall, options } = params
    const { requestId, promise } = broker.create({ sessionId, toolCall, options: [...(options ?? [])] })
    const cancel = () => { broker.resolve(requestId, null) }
    signal?.addEventListener('abort', cancel, { once: true })
    const taskId = taskOf(sessionId)
    emit({
      type: 'permission', requestId, sessionId, toolCall, options,
      ...(taskId ? { taskId } : scoped(operations.context(sessionId) ?? contextFor(sessionId))),
    })
    return promise.finally(() => {
      signal?.removeEventListener('abort', cancel)
      const currentTask = taskOf(sessionId)
      if (currentTask) emit({ type: 'task_permission_closed', taskId: currentTask, requestId })
    })
  }

  let configNow: readonly ConfigOption[] | null = null
  const infoFrom = (configOptions: readonly ConfigOption[] | null | undefined) => {
    configNow = configOptions ?? configNow
    return { mode: 'live', cwd: sessionCwd, reason: '', sessionId, mcp: mcpDesk.status(), ...describeConfig(configNow) }
  }

  function receivePluginMessage(message: unknown) {
    if (parseDiagnosticHealth(message)?.component === 'dsh') diagnosticPeerReady = true
    if (diagnostics?.receive(message)) return
    if (disposed || toolWatchdog.receive(message)) return
    if (ownerChannel.receive(message)) return
    const traceMessage = objectOf(message)
    if (traceMessage?.type === 'trace_model_call' && traceMessage.version === 1 && typeof traceMessage.sessionId === 'string') {
      const id = traceMessage.sessionId
      const update = { sessionUpdate: 'viva_model_call', call: traceMessage.call }
      if (taskSessions.has(id)) emit({ type: 'task_update', taskId: id, update })
      else if (id === sessionId && !recoveryRequired && !operations.isReleased(id)) {
        const context = operations.context(id) ?? contextFor(id)
        if (!conversationContext || context) emit({ type: 'update', sessionId: id, update, ...scoped(context) })
      }
      return
    }
    void questions.receive(message).catch(error => { console.error('[questions] owner authorization failed', error); questions.declineAll() })
    config?.receive(message)
    tasksDesk.receive(message)
    void historyDesk.receive(message)
    pluginsDesk.receive(message)
    mcpDesk.receive(message)
  }

  function wireHostPeer(connected: RpcPeer) {
    if (wiredPeer === connected) return
    wiredPeer = connected
    peer = connected

    connected.onNotification('plugin.message', receivePluginMessage)

    for (const item of pendingToPlugins.splice(0, pendingToPlugins.length)) {
      try {
        connected.notify('plugin.message', item.message, item.settled)
      } catch (err) {
        if (item.settled) queueMicrotask(() => item.settled?.(err instanceof Error ? err : new Error(String(err))))
      }
    }

    connected.onNotification('session.update', raw => {
      const params = raw as HostToBackendNotifications['session.update']
      if (disposed || !params || typeof params.sessionId !== 'string') return
      if ((recoveryRequired && params.sessionId === sessionId) || operations.isReleased(params.sessionId)) return
      const update = params.update
      if (!update || typeof update !== 'object') return
      if (update.sessionUpdate === 'viva_stream') {
        operations.forwardStream(params.sessionId, update)
        return
      }
      if (taskSessions.has(params.sessionId)) {
        emit({ type: 'task_update', taskId: params.sessionId, update })
        return
      }
      if (params.sessionId !== sessionId) return
      if (update.sessionUpdate === 'config_option_update') {
        emit({ type: 'config', info: infoFrom(update.configOptions), ...scoped(contextFor(params.sessionId)) })
        return
      }
      const context = operations.context(params.sessionId)
      if (conversationContext && !context) return
      emit({ type: 'update', sessionId: params.sessionId, update, ...scoped(context) })
    })

    connected.onNotification('session.running', raw => {
      const params = raw as HostToBackendNotifications['session.running']
      if (disposed || typeof params?.sessionId !== 'string') return
      if (params.sessionId === sessionId && operations.userTurn(params.sessionId)) {
        emit({ type: 'human_turn_running', sessionId: params.sessionId })
      }
    })

    connected.onNotification('report.event', raw => {
      const params = raw as HostToBackendNotifications['report.event']
      if (disposed || !params || typeof params.sessionId !== 'string' || typeof params.reportId !== 'string') return
      if (params.type === 'report_written' || params.type === 'report_read' || params.type === 'report_dropped') {
        emit({ type: params.type, reportId: params.reportId, sessionId: params.sessionId })
      }
    })

    connected.onNotification('routing.budgetNotice', raw => {
      if (!disposed) toolWatchdog.receive(raw)
    })

    connected.onRequest('browser.execute', raw => {
      const request = browserRequestOf(raw)
      if (!request) throw new Error(t('main.browser.invalid'))
      const { sessionId, callId } = request
      const turn = operations.turn(sessionId)
      if (!browser || disposed || !taskSessions.has(sessionId) || !turn) {
        throw new Error(t('main.browser.task.only'))
      }
      return browser.execute(request, async (origin, account, signal, instructions) => {
        if (disposed || !taskSessions.has(sessionId) || taskSessions.isUnattended(sessionId) || operations.turn(sessionId) !== turn) return false
        const { outcome } = await presentPermission({
          sessionId,
          toolCall: {
            toolCallId: callId,
            title: t('main.browser.approve.save', { origin, account }),
            rawInput: { description: instructions ?? t('main.browser.approve.save.instructions') },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        }, signal)
        return outcome.outcome === 'selected' && outcome.optionId === 'allow-once'
      })
    })
    connected.onNotification('browser.cancel', raw => {
      const params = objectOf(raw)
      if (typeof params?.sessionId === 'string' && typeof params.callId === 'string') browser?.cancel(params.sessionId, params.callId)
    })

    connected.onRequest('permission.request', async raw => {
      const params = raw as HostToBackendRequests['permission.request']['params']
      if (disposed || !params || typeof params.sessionId !== 'string' || !activeToolSession(params.sessionId)) {
        return { outcome: { outcome: 'cancelled' as const } }
      }
      const turn = operations.turn(params.sessionId)
      if (taskSessions.isUnattended(params.sessionId)) {
        return { outcome: { outcome: 'cancelled' as const } }
      }
      if (
        disposed
        || !activeToolSession(params.sessionId)
        || (conversationContext && !taskSessions.has(params.sessionId) && (!requestContext?.(params.sessionId) || operations.turn(params.sessionId) !== turn))
      ) {
        return { outcome: { outcome: 'cancelled' as const } }
      }
      return presentPermission(params)
    })

    connected.onRequest('routing.decide', async raw => {
      const params = raw as HostToBackendRequests['routing.decide']['params']
      const decision = {
        requestId: String(params?.requestId ?? ''),
        sessionId: String(params?.sessionId ?? ''),
        plan: params?.plan,
      }
      try {
        return await withOperation(
          'task.route',
          () => routing.decide(decision),
          { identities: { requestId: decision.requestId, sessionId: decision.sessionId } },
        )
      } catch (error) {
        emitDiagnostic({
          event: 'operation.progress',
          operation: 'task.route',
          stage: 'failed',
          reason: safeDiagnosticReason(error),
          identities: { requestId: decision.requestId, sessionId: decision.sessionId },
        })
        return { accepted: false as const, reason: t('main.routing-channel.not.taken') }
      }
    })

    connected.onRequest('routing.workList', async raw => {
      const params = raw as HostToBackendRequests['routing.workList']['params']
      if (!routing.workList) return { now: Date.now(), items: [] }
      try {
        return await routing.workList({ sessionId: String(params?.sessionId ?? '') })
      } catch {
        return { now: Date.now(), items: [] }
      }
    })
  }

  async function spawnAndConnect(): Promise<RpcPeer> {
    const server = await ipcFactory({
      preferredDir: env?.DSH_HOME ? path.join(env.DSH_HOME, 'ipc') : null,
      onPeer: connected => {
        if (!disposed) wireHostPeer(connected)
      },
    })
    ipcServer = server
    if (disposed) {
      await server.close()
      throw new Error('dsh bridge was disposed during startup')
    }

    const { command, args } = dshLaunch(dshBin, nodeBin, profile, overlay)
    const proc = spawnFn(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    child = proc

    diagnostics = diagnosticHub()?.attach('dsh', (message, settled) => {
      if (!diagnosticPeerReady) {
        queueMicrotask(() => settled(new Error('Diagnostic child not ready')))
        return
      }
      toPlugins(message, settled)
    })

    const hostIpc = { endpoint: server.endpoint, token: server.token }
    const bootLaunch = launch
      ? { ...launch, hostIpc }
      : launchMessage({ pnpmCommand: null, registry: null, registryToken: '', scopes: [], hostIpc })
    proc.send?.(bootLaunch, err => {
      if (err && !disposed) console.error('[dsh] launch not sent:', err.message)
    })

    let rejectEarlyExit!: (error: Error) => void
    const earlyExit = new Promise<never>((_, reject) => { rejectEarlyExit = reject })
    // Prevent unhandledRejection when `waitForPeer` wins the race and DSH exits later during normal lifecycle.
    earlyExit.catch(() => {})

    proc.on('message', message => {
      if (isHostBootstrapRequest(message)) {
        proc.send?.({
          type: HOST_BOOTSTRAP_REPLY_TYPE,
          endpoint: server.endpoint,
          token: server.token,
        })
      }
    })

    proc.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT)
    })

    proc.on('error', err => {
      const formatted = launchError(err, { command, nodeBin, cwd })
      rejectEarlyExit(new Error(formatted))
      emit({ type: 'error', message: formatted })
    })

    proc.on('exit', (code, signal) => {
      diagnosticPeerReady = false
      failPendingToPlugins(new Error('Diagnostic child disconnected'))
      diagnostics?.close()
      toolWatchdog.clear()
      fresh.dispose()
      operations.dispose()
      resetSessionEpoch()
      currentMemoryOwnerPid = null
      ownerChannel.processExited()
      ownerChannel.close()
      taskSessions.dispose()
      void browser?.dispose()
      pluginsDesk.close()
      peer?.close()
      void server.close()
      const exitMessage = describeError(t('main.acp-bridge.dsh.exited', { value1: String(code ?? signal) }), stderrTail)
      rejectEarlyExit(new Error(exitMessage))
      if (disposed) return
      disposed = true
      if (onExit) onExit({ code, signal, message: exitMessage })
      else emit({ type: 'error', message: exitMessage })
    })

    const connected = await Promise.race([
      server.waitForPeer(STARTUP_CONNECT_TIMEOUT_MS),
      earlyExit,
    ])
    wireHostPeer(connected)
    return connected
  }

  const fresh = createFreshSessions({
    open: async (targetCwd: string, speculative: boolean) => ({
      response: await sessionTiming(onTiming)(
        'session.create',
        () => callHost('session.create', { cwd: targetCwd }),
        speculative ? 'speculative' : 'requested',
      ),
    }),
    close: entry => hostConnection.closeSession({ sessionId: entry.response.sessionId }),
  })
  const freshKey = (targetCwd: string) => targetCwd
  const prepareFresh = () => {
    if (prewarmSessions && !disposed && !closing.size && !failedCloses.size) fresh.prepare(freshKey(sessionCwd), sessionCwd)
    else fresh.clear()
  }

  const taskSessions = createDshTaskSessions({
    connection: () => hostConnection,
    acquire: {
      resume: (sid, targetCwd) => callHost('session.resume', { sessionId: sid, cwd: targetCwd, role: 'task' }),
      fresh: async (targetCwd, adoptWorktrees) => {
        if (adoptWorktrees) {
          const created = await callHost('session.create', { cwd: targetCwd, adoptWorktrees })
          onSessionCreated?.(created.sessionId, targetCwd)
          return created
        }
        const { response } = await fresh.take(freshKey(targetCwd), targetCwd)
        onSessionCreated?.(response.sessionId, targetCwd)
        return response
      },
    },
    foreground: () => ({ sessionId, cwd: sessionCwd, config: configNow }),
    canResume: () => canResume,
    closeResources: (taskId) => browser?.close(taskId),
    prepareFresh,
    canSeeImages: () => seesImages,
    noImagesMessage,
    operations,
    permissions: broker,
    questions,
    selectTaskModel: async ({ sessionId: taskId, resumed, hasImages }) => {
      const currentModelValue = configNow?.find(option => option.id === 'model')?.currentValue
      const foregroundModel = typeof currentModelValue === 'string' ? parseModelValue(currentModelValue) ?? undefined : undefined
      const fallbackModel = foregroundModel?.model || describeConfig(configNow).model || undefined
      if (!overlay) {
        if (resumed || !fallbackModel) return undefined
        return { ...(foregroundModel?.provider ? { provider: foregroundModel.provider } : {}), model: fallbackModel }
      }
      const routed = await routeTaskModel({
        sessionId: taskId,
        preferredProvider: foregroundModel?.provider,
        foregroundModel,
        modality: hasImages ? 'require-image' : 'any',
        resumed,
      })
      if (hasImages && !routed.ok) throw new Error(noImagesMessage())
      if (routed.ok && routed.model) {
        return { ...(routed.provider ? { provider: routed.provider } : {}), model: routed.model }
      }
      if (resumed || !fallbackModel) return undefined
      return { ...(foregroundModel?.provider ? { provider: foregroundModel.provider } : {}), model: fallbackModel }
    },
    preparePrompt: async (_id, text, meta) => {
      const origin = meta?.origin ?? 'router'
      const wrapped = withTaskRequestSource(text, randomUUID())
      if (origin === 'unattended') {
        return withProvenanceHeader(wrapped.text, {
          origin: 'unattended',
          sourceKind: 'unattended',
          sessionKind: 'unattended',
          humanSpans: [],
        })
      }
      if (origin === 'human') {
        return withProvenanceHeader(wrapped.text, {
          origin: 'human',
          sourceKind: 'task-human-steer',
          sessionKind: 'task',
          ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
          ...(meta?.sourceId ? { sourceId: meta.sourceId } : {}),
          ...(meta?.threadId ? { threadId: meta.threadId } : {}),
          ...(meta?.hostDay ? { hostDay: meta.hostDay } : {}),
          humanSpans: wrapped.spans,
        })
      }
      return withProvenanceHeader(wrapped.text, {
        origin: 'router',
        sourceKind: 'task-brief',
        sessionKind: 'task',
        ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
        ...(meta?.threadId ? { threadId: meta.threadId } : {}),
        ...(meta?.hostDay ? { hostDay: meta.hostDay } : {}),
        humanSpans: wrapped.spans,
      })
    },
    steer: async (id, text, meta) => {
      const origin = meta?.origin ?? 'router'
      const wrapped = withTaskRequestSource(text, randomUUID())
      if (origin === 'human') {
        return steerSession(id, wrapped.text, {
          kind: 'viva-task-human-steer',
          ...(meta?.sourceId ? { sourceId: meta.sourceId } : {}),
          ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
          ...(meta?.threadId ? { threadId: meta.threadId } : {}),
          ...(meta?.hostDay ? { hostDay: meta.hostDay } : {}),
          humanSpans: wrapped.payloadSpans,
        })
      }
      return steerSession(id, wrapped.text, {
        kind: 'viva-task-router-message',
        ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
        ...(meta?.threadId ? { threadId: meta.threadId } : {}),
        ...(meta?.hostDay ? { hostDay: meta.hostDay } : {}),
      })
    },
    emit,
    describeError: error => describeError(error, stderrTail),
    describeUnattendedError: error => describeError(error),
    goneMessage: () => t('main.acp-bridge.task.session.gone'),
    stoppedMessage,
  })
  const { resumeTask, startTask, startUnattendedTask, promptTask, cancelTask, closeTask, steerTask } = taskSessions

  async function openSession(beforeOpen?: () => Promise<unknown>) {
    const measure = sessionTiming(onTiming)
    let source = 'cold'
    const { response } = await measure('session.acquire', () => fresh.take(freshKey(sessionCwd), sessionCwd, {
      beforeOpen,
      onUse: value => { source = value },
    }))
    await measure('session.source', async () => {}, source)
    sessionId = response.sessionId
    noteForeground(sessionId)
    onSessionCreated?.(sessionId, sessionCwd)
    prepareFresh()
    return { ...infoFrom(response.configOptions), resumed: false }
  }

  async function resumeOrOpen(resumeSessionId: string | null, targetCwd = sessionCwd) {
    sessionCwd = targetCwd
    if (!resumeSessionId || !canResume || projectMatches?.(resumeSessionId, targetCwd) === false) return openSession()
    let response
    try {
      response = await callHost('session.resume', { sessionId: resumeSessionId, cwd: targetCwd, role: 'main' })
    } catch (err) {
      if (resumeReason(err) !== 'gone') throw err
      console.error('[dsh-bridge] could not resume the saved session, starting a new one:', describeError(err))
      return openSession()
    }
    sessionId = resumeSessionId
    noteForeground(sessionId)
    onSessionCreated?.(sessionId, sessionCwd)
    prepareFresh()
    return { ...infoFrom(response.configOptions), resumed: true }
  }

  async function switchExactly(targetSessionId: string, targetCwd: string, measure: ReturnType<typeof sessionTiming>) {
    const leaving = sessionId
    if (projectMatches?.(targetSessionId, targetCwd) === false) throw new ResumeError('gone', t('session.resume.unsupported'))
    if (targetSessionId === leaving) {
      return { ...infoFrom(configNow ?? undefined), resumed: true }
    }
    if (!canResume) throw new ResumeError('gone', t('session.resume.unsupported'))
    let response
    try {
      await closing.get(targetSessionId)?.catch(() => {})
      response = await callHost('session.resume', { sessionId: targetSessionId, cwd: targetCwd, role: 'main' })
    } catch (err) {
      console.error('[dsh-bridge] could not resume the topic\'s session; staying where it was:', describeError(err))
      throw new ResumeError(resumeReason(err), describeError(err, stderrTail))
    }
    questions.declineAll()
    config?.closeAll()
    resetSessionEpoch()
    if (leaving) {
      broker.cancelAll(leaving)
      retire(leaving, measure)
    }
    sessionId = targetSessionId
    noteForeground(sessionId)
    sessionCwd = targetCwd
    prepareFresh()
    return { ...infoFrom(response.configOptions), resumed: true }
  }

  async function setConfig(configId: string, value: string) {
    try {
      const id = opened(sessionId)
      if (configNow?.find(option => option.id === configId)?.currentValue === value) return infoFrom(configNow)
      const response = await sessionTiming(onTiming)(
        'session.set-config',
        () => hostConnection.setSessionConfigOption({ sessionId: id, configId, value }),
        configId,
      )
      return infoFrom(response.configOptions)
    } catch (err) {
      throw new Error(describeError(err, stderrTail))
    }
  }

  async function start({ resumeSessionId = null as string | null } = {}) {
    try {
      await spawnAndConnect()
      const init = await callHost('host.initialize', {})
      canResume = Boolean(init.canResume)
      seesImages = Boolean(init.imagePromptEnabled)
      const info = await resumeOrOpen(resumeSessionId)
      prepareFresh()
      return info
    } catch (err) {
      peer?.close()
      await ipcServer?.close().catch(() => {})
      throw new Error(describeError(err, stderrTail))
    }
  }

  const threadFor = (conversationId: string | null | undefined, sid: string | null, explicit?: string) =>
    explicit ?? (conversationId ? (topicOfConversation?.(conversationId, sid) ?? conversationId) : undefined)

  async function prompt(
    text: string,
    images: ReadonlyArray<TaskPromptImage> = [],
    { request = true, userTurn = request, onBeforeSend, onStart, sourceId, sourceText, threadId, turnId, held }: {
      request?: boolean
      userTurn?: boolean
      onBeforeSend?: () => void
      onStart?: () => void
      sourceId?: string
      sourceText?: string
      threadId?: string
      turnId?: string
      held?: () => boolean
    } = {},
  ) {
    if (recoveryRequired) throw new Error(t('conversation.stop.unconfirmed'))
    if (isSwitching()) throw new Error(switchingMessage())
    if (images.length && !seesImages) {
      emit({ type: 'error', message: noImagesMessage(), ...scoped(contextFor(sessionId)) })
      return
    }
    const asked = sessionId
    if (asked !== sessionId || isSwitching() || disposed) throw new Error(switchingMessage())
    if (held && !held()) throw new Error(t('main.memory.context.stale'))
    const origin = contextFor(asked)
    const context = origin ? { ...origin } : null
    const effectiveThreadId = threadFor(context?.conversationId, asked, threadId)
    const effectiveSourceText = sourceText !== undefined ? sourceText : text
    const imageRefs = checkImages(images.flatMap(item => typeof item.id === 'string' ? [{ id: item.id }] : [])) ?? []
    const routed = request && asked ? asRequest(text, asked, 'prompt', sourceId, effectiveSourceText, imageRefs, turnId) : null
    const words = routed
      ? withProvenanceHeader(routed.text, {
          origin: 'human',
          sourceKind: 'main-human',
          sessionKind: 'main',
          ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
          ...(sourceId ? { sourceId } : {}),
          ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
          humanSpans: routed.spans,
        })
      : (asked
          ? wrapRawWithProvenance(text, {
              origin: 'router',
              sourceKind: 'viva-report-batch',
              sessionKind: 'main',
              ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
              ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
            }, '').text
          : text)
    if (held && !held()) throw new ForegroundRequestRetired()
    if (asked !== sessionId || isSwitching() || disposed || recoveryRequired) throw new Error(switchingMessage())
    const blocks: readonly HostPromptBlock[] = [
      ...images.map(imageToBlock),
      ...(words ? [{ type: 'text' as const, text: words }] : []),
    ]
    await operations.run({
      sessionId: asked,
      prompt: blocks,
      role: 'main',
      context,
      userTurn,
      held,
      onStart,
      prepare: asked ? () => bindMain(asked) : undefined,
      beforeSend: () => {
        if (asked !== sessionId || isSwitching() || disposed || recoveryRequired) throw new Error(switchingMessage())
        routed?.register()
        onBeforeSend?.()
      },
      onEnd: (response, finalReply) => {
        if (asked === sessionId) toolWatchdog.clear()
        if (isTask(asked)) emit({ type: 'task_end', taskId: asked, stopReason: response.stopReason })
        else if (asked === sessionId) {
          emit({
            type: 'turn_end',
            stopReason: response.stopReason,
            ...(response.stopReason === 'end_turn' && finalReply !== undefined ? { finalReply } : {}),
            ...scoped(context),
          })
        }
      },
      onError: error => {
        if (asked === sessionId) toolWatchdog.clear()
        const message = describeError(error, stderrTail)
        if (isTask(asked)) { if (!disposed) emit({ type: 'task_end', taskId: asked, stopReason: 'error', message }) }
        else if (asked === sessionId) emit({ type: 'error', message, ...scoped(context) })
      },
    })
  }

  async function cancel(expectedSession = sessionId) {
    const asked = sessionId
    if (!peer?.isConnected() || !asked || expectedSession !== asked) return false
    const context = operations.context(asked)
    const settle = (stopReason: 'cancelled' | 'cancel_unconfirmed') => {
      if (asked === sessionId && !disposed) emit({ type: 'turn_end', stopReason, ...scoped(context) })
    }
    return operations.cancelInTime(asked, () => {
      if (asked !== sessionId || disposed) return
      recoveryRequired = true
      settle('cancel_unconfirmed')
    }, {
      onRequested() {
        emit({ type: 'turn_stopping', ...scoped(context) })
        toolWatchdog.clear()
        operations.endUserTurn(asked)
        endRequestsOf(asked)
        questions.declineAll()
        config?.closeAll()
      },
      onPreparingCancelled: () => settle('cancelled'),
    })
  }

  function endRequestsOf(id: string) {
    try { routing.endTurn({ sessionId: id, reason: 'cancelled' }) }
    catch (err) { console.error('[dsh-bridge] could not end the requests of a stopped session:', describeError(err)) }
  }

  function retire(id: string, measure: ReturnType<typeof sessionTiming>) {
    if (closing.has(id)) return
    endRequestsOf(id)
    const cleanup = (async () => {
      if (operations.has(id)) {
        try {
          if (!operations.cancelPreparing(id, () => {})) {
            await measure('session.cancel', () => hostConnection.cancel({ sessionId: id }))
          }
        } catch (err) {
          console.error('[dsh-bridge] cancel failed; still closing session:', describeError(err))
        }
      }
      await measure('session.close', () => hostConnection.closeSession({ sessionId: id }))
    })()
    closing.set(id, cleanup)
    void cleanup.then(() => {
      closing.delete(id)
      failedCloses.delete(id)
      if (!switching && sessionId) prepareFresh()
    }, err => {
      closing.delete(id)
      failedCloses.add(id)
      console.error('[dsh-bridge] session cleanup failed; will retry before another cold session:', describeError(err))
    })
  }

  async function switchSession(targetSessionId: string | null, targetCwd = sessionCwd, { exactly = false } = {}) {
    if (recoveryRequired) throw new Error(t('conversation.stop.unconfirmed'))
    if (switching) throw Error(t('main.acp-bridge.preparing.the.session.please.wait'))
    switching = true
    const measure = sessionTiming(onTiming)
    try {
      if (targetSessionId && exactly) return await measure('session.switch', () => switchExactly(targetSessionId, targetCwd, measure))
      return await measure('session.switch', async () => {
        const leaving = sessionId
        questions.declineAll()
        config?.closeAll()
        resetSessionEpoch()
        if (leaving) broker.cancelAll(leaving)
        sessionId = null
        noteForeground(null)
        configNow = null
        for (const id of failedCloses) retire(id, measure)
        if (leaving) retire(leaving, measure)
        const barriers = [...closing.values()]
        const released = () => measure('session.wait-for-close', () => Promise.all(barriers))
        if (targetSessionId) {
          await released()
          return resumeOrOpen(targetSessionId, targetCwd)
        }
        sessionCwd = targetCwd
        if (closing.size > 1) await released()
        return openSession()
      })
    } catch (err) {
      if (err instanceof ResumeError) throw err
      throw new Error(describeError(err, stderrTail))
    } finally {
      switching = false
      if (sessionId) prepareFresh()
    }
  }

  async function fork({ before, words, occurrence, sourceId, cwd: targetCwd }: { before?: number, words?: string, occurrence?: number, sourceId?: string, cwd?: string } = {}): Promise<
    { ok: false, reason: string } | { ok: true, info: Awaited<ReturnType<typeof switchSession>> }
  > {
    return preparingSwitch(async () => {
      const directory = targetCwd ?? sessionCwd
      if (!sessionId) return { ok: false as const, reason: 'missing' }
      if (projectMatches?.(sessionId, directory) === false) return { ok: false as const, reason: 'missing' }
      let result: BackendToHostRequests['session.fork']['result']
      try {
        result = await callHost(
          'session.fork',
          { sessionId, before, words, occurrence, ...(sourceId ? { sourceId } : {}), cwd: targetCwd },
          { timeoutMs: FORK_TIMEOUT_MS, signal: sessionEpoch.signal },
        )
      } catch {
        return { ok: false as const, reason: 'unavailable' }
      }
      if (!result.ok) return { ok: false as const, reason: result.reason }
      onSessionCreated?.(result.sessionId, directory)
      return { ok: true as const, info: await switchSession(result.sessionId, directory, { exactly: true }) }
    })
  }

  let preparing = 0
  async function preparingSwitch<T>(work: () => Promise<T>): Promise<T> {
    preparing += 1
    try {
      return await work()
    } finally {
      preparing -= 1
    }
  }

  /** Keep the current binding until the replacement and its durable selection are ready. */
  async function clearContext(model: string | null, commit: (id: string) => void) {
    if (switching || recoveryRequired) throw new Error(t('context.busy'))
    switching = true
    const leaving = sessionId
    const measure = sessionTiming(onTiming)
    let candidate: string | null = null
    try {
      const { response } = await fresh.take(freshKey(sessionCwd), sessionCwd, {})
      candidate = response.sessionId
      let options = response.configOptions
      if (model && describeConfig(options ?? null).modelValue !== model) {
        options = (await hostConnection.setSessionConfigOption({ sessionId: candidate, configId: 'model', value: model })).configOptions
        if (describeConfig(options ?? null).modelValue !== model) throw new Error(t('context.failed'))
      }
      if (disposed || leaving !== sessionId) throw new Error(t('context.failed'))
      onSessionCreated?.(candidate, sessionCwd)
      commit(candidate)
      sessionId = candidate
      candidate = null
      resetSessionEpoch()
      noteForeground(sessionId)
      if (leaving) { broker.cancelAll(leaving); retire(leaving, measure) }
      configNow = null
      return { ...infoFrom(options), resumed: false }
    } finally {
      switching = false
      if (candidate) retire(candidate, measure)
      prepareFresh()
    }
  }

  const newSession = () => switchSession(null)
  const reloadSession = () => { fresh.reset(); return switchSession(sessionId) }

  async function steer(
    text: string,
    sourceId?: string,
    held: () => boolean = () => true,
    retiredReason: () => 'idle' | 'unavailable' = () => 'unavailable',
    onDispatch?: () => void,
    threadId?: string,
    turnId?: string,
    sourceText?: string,
  ) {
    const retired = () => ({ ok: false as const, reason: retiredReason(), delivery: 'not-sent' as const })
    if (!held()) return retired()
    if (!sessionId || recoveryRequired) return { ok: false as const, reason: 'unavailable', delivery: 'not-sent' as const }
    const asked = sessionId
    if (!held()) return retired()
    if (asked !== sessionId || isSwitching() || disposed) return { ok: false as const, reason: 'unavailable', delivery: 'not-sent' as const }
    const context = contextFor(asked)
    const effectiveThreadId = threadFor(context?.conversationId, asked, threadId)
    const request = asRequest(text, asked, 'interjection', sourceId, sourceText ?? text, undefined, turnId)
    const wrapped = interjection(request.text)
    const prefixLength = wrapped.length - request.text.length
    const spans = request.spans.map(({ start, end }) => ({ start: start + prefixLength, end: end + prefixLength }))
    const undelivered = () => routing.fail({ requestId: request.requestId, sessionId: asked, reason: 'undelivered' })
    if (!held()) return retired()
    if (asked !== sessionId || isSwitching() || disposed) return { ok: false as const, reason: 'unavailable', delivery: 'not-sent' as const }
    request.register()
    onDispatch?.()
    const result = await steerSession(asked, wrapped, {
      kind: 'viva-main-human-steer',
      ...(sourceId ? { sourceId } : {}),
      ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
      ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
      humanSpans: spans,
    }, sessionEpoch.signal)
    if (!result.ok && result.reason !== NO_PLUGIN) {
      undelivered()
    }
    return result
  }

  const VALID_REPORT_STATES: ReadonlySet<string> = new Set(['read', 'pending', 'none', 'missing', 'failed'])

  async function reportStatus(session: string, reportId: string, token: string): Promise<ReportState> {
    if (!session || !peer?.isConnected()) return NO_PLUGIN
    try {
      // A retiring session is handing its receipt history back to storage. Only its own
      // receipt query waits for that handoff, within the original request budget.
      const cleanup = closing.get(session)
      let timeoutMs = STEER_TIMEOUT_MS
      if (cleanup) {
        const deadline = Date.now() + timeoutMs
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([cleanup, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs) })])
        } finally { clearTimeout(timer) }
        timeoutMs = deadline - Date.now()
        if (timeoutMs <= 0) return 'failed'
      }
      const reply = await callHost('report.status', { sessionId: session, reportId, token }, { timeoutMs })
      return VALID_REPORT_STATES.has(reply?.status) ? reply.status : NO_PLUGIN
    } catch {
      return NO_PLUGIN
    }
  }

  const currentSession = (): string | null => sessionId
  const canSeeImages = (): boolean => seesImages

  async function pickImageModel(preferredProvider?: string): Promise<{ provider: string, model: string } | null> {
    if (!overlay || !sessionId || !peer?.isConnected()) return null
    const routed = await routeTaskModel({
      sessionId,
      preferredProvider,
      modality: 'require-image',
    })
    return routed.ok && routed.provider && routed.model ? { provider: routed.provider, model: routed.model } : null
  }

  function respondPermission(requestId: string, optionId: string | null) {
    return broker.resolve(requestId, optionId)
  }

  const answerQuestion = (
    questionId: string,
    answers: unknown,
    operation?: string,
    options?: { recordMemory?: boolean, onSourceIds?: (sourceIds: Readonly<Record<string, string>>) => void },
  ): Promise<boolean> =>
    questions.answer(questionId, answers, operation, options)

  const taskWaits = taskSessions.waits
  const sessionWaits = (): SessionWaits => (sessionId
    ? { permissions: broker.pendingFor(sessionId), questions: questions.pendingOf(null), secrets: config?.pendingSecrets() ?? [] }
    : { permissions: [], questions: [], secrets: [] })
  const provideSecrets = (requestId: string, values: Record<string, unknown> | null) => config?.provideSecrets(requestId, values) ?? false

  function endTree(target: ChildProcess) {
    if (!isRunning(target)) return
    if (platform === 'win32' && target.pid) {
      spawnFn('taskkill', ['/pid', String(target.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on?.('error', () => target.kill())
    } else {
      target.kill('SIGTERM')
    }
  }

  function dispose() {
    disposed = true
    diagnosticPeerReady = false
    failPendingToPlugins(new Error('Diagnostic child disconnected'))
    diagnostics?.close()
    toolWatchdog.clear()
    fresh.dispose()
    operations.dispose()
    resetSessionEpoch()
    currentMemoryOwnerPid = null
    ownerChannel.close()
    taskSessions.dispose()
    const closedBrowser = browser?.dispose() ?? Promise.resolve()
    broker.cancelAll()
    pluginsDesk.close()
    peer?.close()
    const closedServer = ipcServer?.close() ?? Promise.resolve()
    if (!child || !isRunning(child)) return Promise.all([closedServer, closedBrowser]).then(() => undefined)
    const target = child
    const exited = new Promise(resolve => target.once('exit', resolve))
    if (target.connected) target.disconnect?.()
    setTimeout(() => endTree(target), SHUTDOWN_GRACE_MS).unref?.()
    setTimeout(() => isRunning(target) && target.kill('SIGKILL'), SHUTDOWN_GRACE_MS * 2).unref?.()
    return Promise.all([closedServer, closedBrowser, exited]).then(() => undefined)
  }

  const workingTasks = taskSessions.workingCount
  const busyTasks = taskSessions.busyCount

  function plugins(op: PluginsOp, args: Record<string, unknown> = {}): Promise<PluginsResult> {
    if (!peer?.isConnected()) return Promise.resolve({ ok: false, problem: 'disconnected' })
    return pluginsDesk.call(op, args)
  }

  const pid = () => (child && isRunning(child) ? child.pid : null)
  const memoryOwnerPid = () => (child && isRunning(child) ? currentMemoryOwnerPid : null)
  const isSwitching = () => switching || preparing > 0
  const applyMcp = () => mcpDesk.push()
  const restartMcp = (name: string) => mcpDesk.restart(name)

  const promptTaskWithImages: typeof promptTask = async (taskId, text, meta, images = []) => {
    if (images.length && !seesImages) {
      if (!disposed && taskSessions.has(taskId)) emit({ type: 'task_end', taskId, stopReason: 'error', message: noImagesMessage() })
      return
    }
    return promptTask(taskId, text, meta, images)
  }

  return {
    applyMcp,
    restartMcp,
    start,
    prompt,
    steer,
    reportStatus,
    currentSession,
    canSeeImages,
    pickImageModel,
    fork,
    resumeTask,
    startTask,
    startUnattendedTask,
    promptTask: promptTaskWithImages,
    canReadImages: () => seesImages,
    cancelTask,
    closeTask,
    steerTask,
    cancel,
    taskProgress: async (request: import('../shared/task-progress.ts').ProgressRequest, signal: AbortSignal, selected = 'main') => {
      if (selected === 'off' || disposed || recoveryRequired || !taskSessions.has(request.sessionId)) return null
      const current = () => selected === 'main' ? configNow?.find(option => option.id === 'model')?.currentValue : selected
      const value = current()
      const target = typeof value === 'string' ? parseModelValue(value) : null
      if (!target) return null
      const text = await callHost('task.progress', { ...request, target }, { signal })
      if (value !== current()) return null
      return typeof text === 'string' && text.length <= 2000 ? text : null
    },
    clearContext,
    async compactContext() {
      const id = opened(sessionId)
      await bindMain(id)
      if (id !== sessionId) throw new Error(t('context.failed'))
      return (await callHost('session.compact', { sessionId: id }, { signal: sessionEpoch.signal })).compacted
    },
    newSession,
    switchSession,
    reloadSession,
    setConfig,
    respondPermission,
    answerQuestion,
    taskWaits,
    sessionWaits,
    provideSecrets,
    plugins,
    workingTasks,
    busyTasks,
    needsRecovery: () => recoveryRequired,
    isSwitching,
    dispose,
    pid,
    memoryOwnerPid,
    memory,
  }
}

export type DshBridge = ReturnType<typeof createDshBridge>
