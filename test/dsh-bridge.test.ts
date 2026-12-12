import type { SpawnOptions } from 'node:child_process'
import { appToMcpOf, type AppToMcp, type McpServerEntry } from '../src/shared/mcp-channel.ts'
import { decodeInfo, decodePermission } from '../src/renderer/agent-event-decoder.ts'
import { objectOf } from '../src/shared/unknown-value.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDshBridge as createBridge } from '../src/backend/dsh-bridge.ts'
import { MEMORY_HOST_PROTOCOL } from '../src/memory/contracts/host.ts'
import {
  HOST_RPC_INVALID_PARAMS,
  HostRpcError,
  type HostConfigOption,
  type HostPromptBlock,
  type HostStopReason,
  type HostToBackendRequests,
} from '../src/shared/dsh-host-protocol.ts'
import type { RpcPeer } from '../src/shared/node/dsh-ipc-transport.ts'
import { createFakeHostChild, createInMemoryHostIpc, type FakeHostChild } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'
import { requestsIn, withoutHeaders } from '../src/shared/request-routing/header.ts'

type Options = Parameters<typeof createBridge>[0]
type BridgeEvent = Parameters<Options['emit']>[0]
type Log = unknown[][]

interface ScriptedHost {
  initialize?(): Promise<{ imagePromptEnabled: boolean, canResume: boolean }>
  newSession?(params: { cwd: string }): Promise<{ sessionId: string, configOptions: readonly HostConfigOption[] }>
  resumeSession?(params: { sessionId: string, cwd: string }): Promise<{ configOptions: readonly HostConfigOption[] }>
  prompt?(params: { sessionId: string, blocks: readonly HostPromptBlock[] }): Promise<{ stopReason: HostStopReason, finalReply?: boolean }>
  cancel?(params: { sessionId: string }): Promise<void>
  closeSession?(params: { sessionId: string }): Promise<object>
  setSessionConfigOption?(params: { sessionId: string, configId: string, value: string | boolean }): Promise<{ configOptions: readonly HostConfigOption[] }>
}

type HostFactory = (peer: RpcPeer) => ScriptedHost

const SESSION = 'session-1'
const OLDER_SESSION = 'session-0'
const modelOptions = (currentValue: string): readonly HostConfigOption[] => [{
  id: 'model',
  name: 'Model',
  type: 'select',
  currentValue,
  options: [{
    group: 'deepseek-official',
    name: 'DeepSeek',
    options: [
      { value: 'v4-flash', name: 'DeepSeek V4 Flash' },
      { value: 'v4-pro', name: 'DeepSeek V4 Pro' },
    ],
  }],
}]
const MODEL_OPTIONS = modelOptions('v4-flash')

let lastPrompt = ''

function textOf(blocks: readonly HostPromptBlock[]): string {
  const block = blocks[0]
  assert.ok(block?.type === 'text')
  return block.text
}

function wireHost(peer: RpcPeer, impl: ScriptedHost) {
  peer.onRequest('host.initialize', () => impl.initialize ? impl.initialize() : Promise.resolve({ imagePromptEnabled: false, canResume: true }))
  peer.onRequest('session.create', raw => impl.newSession!(raw as { cwd: string }))
  peer.onRequest('session.resume', raw => impl.resumeSession!(raw as { sessionId: string, cwd: string }))
  peer.onRequest('session.prompt', raw => impl.prompt!(raw as { sessionId: string, blocks: readonly HostPromptBlock[] }))
  peer.onRequest('session.cancel', async raw => { await impl.cancel?.(raw as { sessionId: string }); return {} })
  peer.onRequest('session.close', raw => impl.closeSession ? impl.closeSession(raw as { sessionId: string }) : Promise.resolve({}))
  peer.onRequest('session.setConfig', raw => impl.setSessionConfigOption!(raw as { sessionId: string, configId: string, value: string | boolean }))
  peer.onRequest('routing.bind', async () => ({}))
  peer.onRequest('routing.foreground', async () => ({}))
}

function createScriptedBridge({
  hostFactory,
  onSpawn,
  ...options
}: Omit<Options, 'profile' | 'spawnFn' | 'ipcFactory'> & {
  hostFactory: HostFactory
  onSpawn?: (bin: string, args: readonly string[], spawnOptions: SpawnOptions, child: FakeHostChild) => void
}) {
  const { ipcFactory, backendPeer, hostPeer } = createInMemoryHostIpc()
  const impl = hostFactory(hostPeer)
  wireHost(hostPeer, impl)
  let spawnedChild: FakeHostChild | undefined
  const bridge = createBridge({
    ...options,
    profile: 'viva',
    ipcFactory,
    spawnFn: ((bin: string, args: readonly string[], spawnOpts: SpawnOptions) => {
      spawnedChild = createFakeHostChild()
      onSpawn?.(bin, args, spawnOpts, spawnedChild)
      return spawnedChild
    }) as unknown as Options['spawnFn'],
  })
  return { bridge, backendPeer, hostPeer, child: () => spawnedChild! }
}

function scriptedAgent(log: Log, { resumable = true } = {}): HostFactory {
  return peer => ({
    async initialize() {
      log.push(['initialize'])
      return { imagePromptEnabled: false, canResume: resumable }
    },
    async resumeSession(params) {
      log.push(['resumeSession', params.sessionId, params.cwd])
      if (![SESSION, OLDER_SESSION].includes(params.sessionId)) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session is not resumable: ${params.sessionId}`)
      }
      return { configOptions: MODEL_OPTIONS }
    },
    async newSession(params) {
      log.push(['newSession', params.cwd])
      return { sessionId: SESSION, configOptions: MODEL_OPTIONS }
    },
    async prompt(params) {
      lastPrompt = textOf(params.blocks)
      log.push(['prompt', withoutHeaders(lastPrompt)])
      peer.notify('session.update', { sessionId: 'other-session', update: { sessionUpdate: 'viva_stream', key: 'k-other', kind: 'settle', blocks: [{ type: 'text', text: 'ignored' }] } })
      const decision = await peer.request<HostToBackendRequests['permission.request']['result']>('permission.request', {
        sessionId: SESSION,
        toolCall: { toolCallId: 't1', title: '写入 notes.md', kind: 'edit' },
        options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }],
      })
      log.push(['decision', decision.outcome])
      return { stopReason: 'end_turn', finalReply: false }
    },
    async cancel(params) {
      log.push(['cancel', params.sessionId])
    },
    async closeSession(params) {
      log.push(['closeSession', params.sessionId])
      return {}
    },
    async setSessionConfigOption(params) {
      log.push(['setConfig', params.configId, params.value])
      if (params.value !== 'v4-pro') throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown model option: ${String(params.value)}`)
      const configOptions = modelOptions(params.value)
      peer.notify('session.update', { sessionId: SESSION, update: { sessionUpdate: 'config_option_update', configOptions } })
      return { configOptions }
    },
  })
}

test('a new topic without MCP does not wait for old cleanup; late updates and permissions stay detached', { timeout: 5000 }, async t => {
  let releaseClose!: () => void
  let created = 0
  let cancelled = 0
  const events: BridgeEvent[] = []
  const timings: Parameters<NonNullable<Options['onTiming']>>[0][] = []
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve })
  const { bridge, hostPeer, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: e => events.push(e),
    onTiming: s => timings.push(s),
    hostFactory: peer => ({
      ...scriptedAgent([])(peer),
      async newSession() { return { sessionId: `topic-${++created}`, configOptions: MODEL_OPTIONS } },
      async closeSession() { await closeGate; return {} },
      async cancel() { cancelled++ },
    }),
  })
  t.after(async () => { releaseClose(); child()?.exit(0); await bridge.dispose() })
  const old = await bridge.start()
  const next = await bridge.newSession()
  assert.notEqual(old.sessionId, next.sessionId)
  assert.equal(cancelled, 0, 'idle sessions need no redundant cancellation notification')
  assert.ok(old.sessionId)
  hostPeer.notify('session.update', { sessionId: old.sessionId, update: { sessionUpdate: 'viva_stream', key: 'late', kind: 'settle', blocks: [{ type: 'text', text: 'late' }] } })
  const decision = await hostPeer.request<HostToBackendRequests['permission.request']['result']>('permission.request', {
    sessionId: old.sessionId,
    toolCall: { toolCallId: 'old', title: 'old' },
    options: [],
  })
  assert.equal(decision.outcome.outcome, 'cancelled')
  assert.equal(events.length, 0, 'what the old session says reaches nothing')
  assert.ok(timings.some(s => s.stage === 'session.switch' && s.ok))
  assert.equal(timings.some(s => s.stage === 'session.close'), false, 'switch finished before cleanup')
  const queried: string[] = []
  hostPeer.onRequest('report.status', raw => {
    queried.push((raw as { sessionId: string }).sessionId)
    return { status: 'read' }
  })
  const receipt = bridge.reportStatus(old.sessionId, 'report', 'token')
  assert.ok(next.sessionId)
  assert.equal(await bridge.reportStatus(next.sessionId, 'other', 'token'), 'read')
  assert.deepEqual(queried, [next.sessionId])
  releaseClose()
  assert.equal(await receipt, 'read')
  assert.deepEqual(queried, [next.sessionId, old.sessionId])
})

test('a ready spare bypasses a slow old close', { timeout: 5000 }, async t => {
  let created = 0
  let releaseClose!: () => void
  let prepared!: () => void
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve })
  const ready = new Promise<void>(resolve => { prepared = resolve })
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: () => {},
    prewarmSessions: true,
    mcpServers: () => [{ name: 'safe', entry: { transport: 'stdio', command: 'safe', args: [], env: {} } }],
    hostFactory: peer => ({
      ...scriptedAgent([])(peer),
      async newSession() { const sessionId = `topic-${++created}`; if (created === 2) prepared(); return { sessionId, configOptions: MODEL_OPTIONS } },
      async closeSession() { await closeGate; return {} },
    }),
  })
  t.after(async () => { releaseClose(); child()?.exit(0); await bridge.dispose() })
  await bridge.start()
  await ready
  await new Promise(resolve => setImmediate(resolve))
  const next = await bridge.newSession()
  assert.equal(next.sessionId, 'topic-2')
  assert.deepEqual(next.mcp, { active: [], connecting: [], dropped: [] }, 'how servers stand comes from viva-mcp, not from opening sessions')
  assert.equal(created, 2, 'do not accumulate new spares while old cleanup is outstanding')
})

test('setting an already selected model does not make a protocol call', async t => {
  const log: Log = []
  const { bridge, child } = createScriptedBridge({ routing: testRequests(), dshBin: '/fake/dsh', cwd: '/work', emit: () => {}, hostFactory: scriptedAgent(log) })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  await bridge.start()
  assert.equal((await bridge.setConfig('model', 'v4-flash')).modelValue, 'v4-flash')
  assert.equal(log.some(entry => entry[0] === 'setConfig'), false)
})

test('retrying a failed topic switch does not cancel a background task permission', async t => {
  let closes = 0
  let created = 0
  const events: BridgeEvent[] = []
  const { bridge, hostPeer, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: event => events.push(event),
    mcpServers: () => [{ name: 'safe', entry: { transport: 'stdio', command: 'safe', args: [], env: {} } }],
    hostFactory: peer => ({
      ...scriptedAgent([])(peer),
      async newSession() { return { sessionId: `topic-${++created}`, configOptions: MODEL_OPTIONS } },
      async closeSession() { if (++closes === 1) throw Error('retry close'); return {} },
    }),
  })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  await bridge.start()
  assert.equal((await bridge.resumeTask({ taskId: OLDER_SESSION })).ok, true)
  let answered = false
  const permission = hostPeer.request<HostToBackendRequests['permission.request']['result']>('permission.request', {
    sessionId: OLDER_SESSION,
    toolCall: { toolCallId: 'background', title: 'Background tool' },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
  }).then(result => { answered = true; return result })
  await new Promise(resolve => setImmediate(resolve))
  const request = events.find(event => event.type === 'permission')
  await bridge.newSession()
  await bridge.newSession()
  assert.equal(answered, false)
  assert.ok(request && typeof request.requestId === 'string')
  assert.equal(bridge.respondPermission(request.requestId, 'yes'), true)
  assert.equal((await permission).outcome.outcome, 'selected')
})

test('dsh bridge initializes, opens a session, relays updates and answers permission requests', async () => {
  const log: Log = []
  const events: BridgeEvent[] = []
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    env: {},
    onSpawn: (bin, args, options) => {
      log.push(['spawn', bin, args.join(' '), options.cwd])
    },
    hostFactory: scriptedAgent(log),
    emit: event => {
      events.push(event)
      if (event.type === 'permission') {
        const permission = decodePermission(event)
        assert.ok(permission)
        setImmediate(() => bridge.respondPermission(permission.requestId, 'yes'))
      }
    },
  })

  const info = await bridge.start()
  await bridge.prompt('写个笔记')
  assert.equal(await bridge.cancel(), false, 'an idle stop issues no native cancel')

  assert.deepEqual([info.mode, info.model, info.modelValue, info.cwd], ['live', 'DeepSeek V4 Flash', 'v4-flash', '/work'])
  assert.deepEqual(info.models.map(m => [m.name, m.group]), [['DeepSeek V4 Flash', 'DeepSeek'], ['DeepSeek V4 Pro', 'DeepSeek']])
  assert.deepEqual(log, [
    ['spawn', '/fake/dsh', '--profile viva', '/work'],
    ['initialize'],
    ['newSession', '/work'],
    ['prompt', '写个笔记'],
    ['decision', { outcome: 'selected', optionId: 'yes' }],
  ])
  assert.deepEqual(requestsIn(lastPrompt).map(request => request.words), ['写个笔记'], 'the words go as a request, under its header')
  assert.deepEqual(events.map(e => objectOf(e.update)?.sessionUpdate ?? e.type), ['permission', 'turn_end'])
  assert.equal(decodePermission(events[0])?.toolCall.title, '写入 notes.md')
  assert.equal(events.at(-1)?.stopReason, 'end_turn')

  const proc = child()
  const disposed = bridge.dispose()
  assert.equal(proc.connected, false)
  proc.exit(0)
  await disposed
})

test('dsh bridge reports an unexpected dsh exit with its stderr tail', async () => {
  const events: BridgeEvent[] = []
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    hostFactory: scriptedAgent([]),
    emit: event => events.push(event),
  })
  await bridge.start()

  child().stderr.write('Error: DEEPSEEK_API_KEY rejected\n')
  await new Promise(resolve => setImmediate(resolve))
  child().exit(1, null)

  assert.equal(events.at(-1)?.type, 'error')
  assert.match(String(events.at(-1)?.message), /dsh 已退出（1）.*DEEPSEEK_API_KEY rejected/)
})

test('dsh bridge switches the model via session.setConfig and relays config updates', async () => {
  const log: Log = []
  const events: BridgeEvent[] = []
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    hostFactory: scriptedAgent(log),
    emit: event => events.push(event),
  })
  await bridge.start()

  const info = await bridge.setConfig('model', 'v4-pro')

  assert.deepEqual([info.model, info.modelValue], ['DeepSeek V4 Pro', 'v4-pro'])
  assert.deepEqual(log.at(-1), ['setConfig', 'model', 'v4-pro'])
  assert.equal(events.at(-1)?.type, 'config')
  assert.equal(decodeInfo(events.at(-1)?.info)?.model, 'DeepSeek V4 Pro')
  await assert.rejects(bridge.setConfig('model', 'nope'), /unknown model option/)
  child().exit(0)
  await bridge.dispose()
})

function bridgeWith(agent: (log: Log) => HostFactory) {
  const log: Log = []
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    hostFactory: agent(log),
    emit: () => {},
  })
  return { log, bridge, child }
}

test('dsh bridge resumes the saved session so dsh keeps the earlier context', async () => {
  const { log, bridge, child } = bridgeWith(l => scriptedAgent(l))

  const info = await bridge.start({ resumeSessionId: SESSION })

  assert.deepEqual([info.sessionId, info.resumed, info.model], [SESSION, true, 'DeepSeek V4 Flash'])
  assert.deepEqual(log.slice(1), [['resumeSession', SESSION, '/work']])
  child().exit(0)
  await bridge.dispose()
})

test('dsh bridge falls back to a new session when the saved one cannot be resumed', async () => {
  const unknown = bridgeWith(l => scriptedAgent(l))
  const unsupported = bridgeWith(l => scriptedAgent(l, { resumable: false }))

  const afterUnknown = await unknown.bridge.start({ resumeSessionId: 'gone' })
  const afterUnsupported = await unsupported.bridge.start({ resumeSessionId: SESSION })

  assert.deepEqual([afterUnknown.sessionId, afterUnknown.resumed], [SESSION, false])
  assert.deepEqual(unknown.log.slice(1).map(entry => entry[0]), ['resumeSession', 'newSession'])
  assert.deepEqual([afterUnsupported.resumed, unsupported.log.slice(1).map(entry => entry[0])], [false, ['newSession']])
  unknown.child().exit(0)
  unsupported.child().exit(0)
  await Promise.all([unknown.bridge.dispose(), unsupported.bridge.dispose()])
})

test('dsh bridge switches to an older session for a reopened conversation, or to a fresh one', async () => {
  const { log, bridge, child } = bridgeWith(l => scriptedAgent(l))
  await bridge.start()

  const reopened = await bridge.switchSession(OLDER_SESSION)
  const fresh = await bridge.switchSession(null)

  assert.deepEqual([reopened.sessionId, reopened.resumed], [OLDER_SESSION, true])
  assert.deepEqual([fresh.sessionId, fresh.resumed], [SESSION, false])
  assert.deepEqual(log.slice(1).filter(entry => entry[0] !== 'cancel'), [
    ['newSession', '/work'],
    ['closeSession', SESSION],
    ['resumeSession', OLDER_SESSION, '/work'],
    ['closeSession', OLDER_SESSION],
    ['newSession', '/work'],
  ])
  child().exit(0)
  await bridge.dispose()
})

async function eventually(check: () => boolean, { ms = 2000, every = 5 } = {}) {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, every))
}

test('dsh bridge explains a launch failure: missing Node.js versus a missing working directory', async () => {
  const messages: string[] = []
  const launch = (cwd: string) =>
    createBridge({
      routing: testRequests(),
      dshBin: '/x/bin.js',
      profile: 'viva',
      cwd,
      ipcFactory: async () => ({
        endpoint: '/in-memory/err.sock',
        token: '0'.repeat(64),
        waitForPeer: () => new Promise<RpcPeer>(() => {}),
        close: async () => {},
      }),
      spawnFn: (() => {
        const child = createFakeHostChild()
        setImmediate(() => child.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' })))
        return child
      }) as unknown as Options['spawnFn'],
      emit: e => messages.push(String(e.message)),
    })

  launch(process.cwd()).start().catch(() => {})
  launch('/definitely/not/here').start().catch(() => {})

  const missingNode = () => messages.some(m => /找不到 Node\.js/.test(m))
  const missingDir = () => messages.some(m => m === '工作目录不存在：/definitely/not/here')
  await eventually(() => missingNode() && missingDir())
  assert.ok(missingNode(), JSON.stringify(messages))
  assert.ok(missingDir(), JSON.stringify(messages))
})

test('what the conversation on screen waits on is there to read while it waits, and gone once answered', async () => {
  const log: Log = []
  const seen: ReturnType<ReturnType<typeof createBridge>['sessionWaits']>[] = []
  const { bridge, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    env: {},
    hostFactory: scriptedAgent(log),
    emit: event => {
      if (event.type !== 'permission') return
      const permission = decodePermission(event)
      assert.ok(permission)
      seen.push(bridge.sessionWaits())
      setImmediate(() => bridge.respondPermission(permission.requestId, 'yes'))
    },
  })
  assert.deepEqual(bridge.sessionWaits(), { permissions: [], questions: [], secrets: [] }, 'no session yet: nothing')
  await bridge.start()
  await bridge.prompt('写个笔记')
  assert.deepEqual(seen.map(waits => [waits.permissions.map(wait => objectOf(wait.toolCall)?.title), waits.questions]), [[['写入 notes.md'], []]])
  assert.equal(Array.isArray(seen[0]!.permissions[0]!.options) && seen[0]!.permissions[0]!.options.length > 0, true, 'with the options it was asked with')
  assert.deepEqual(bridge.sessionWaits(), { permissions: [], questions: [], secrets: [] }, 'answered: no longer waiting')
  child().exit(0)
  await bridge.dispose()
})

test('a session the bridge leaves ends its turn at the host: what it left undecided fails as cancelled', { timeout: 5000 }, async t => {
  const requests = testRequests()
  let created = 0
  const { bridge, child } = createScriptedBridge({
    routing: requests,
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: () => {},
    hostFactory: peer => ({
      ...scriptedAgent([])(peer),
      async newSession() { return { sessionId: `topic-${++created}`, configOptions: MODEL_OPTIONS } },
      async prompt(params) { lastPrompt = textOf(params.blocks); return { stopReason: 'end_turn', finalReply: false } },
    }),
  })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  await bridge.start()
  await bridge.prompt('写个笔记')
  const [asked] = requestsIn(lastPrompt)
  assert.equal(requests.store.get(asked!.id)?.status, 'received', 'nothing decided it, and no turn end came through')
  await bridge.newSession()
  assert.deepEqual([requests.store.get(asked!.id)?.status, requests.store.get(asked!.id)?.failure], ['failed', 'cancelled'])
})

test('stopping the turn ends its requests at once: nothing is decided for it while it winds down', { timeout: 5000 }, async t => {
  const requests = testRequests()
  let entered!: () => void
  let resolveNative!: (value: { stopReason: HostStopReason, finalReply?: boolean }) => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const native = new Promise<{ stopReason: HostStopReason, finalReply?: boolean }>(resolve => { resolveNative = resolve })
  const { bridge, child } = createScriptedBridge({
    routing: requests,
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: () => {},
    hostFactory: peer => ({
      ...scriptedAgent([])(peer),
      async prompt(params) { lastPrompt = textOf(params.blocks); entered(); return native },
      async cancel() { resolveNative({ stopReason: 'cancelled', finalReply: false }) },
    }),
  })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  const { sessionId } = await bridge.start()
  assert.ok(sessionId)
  const running = bridge.prompt('写个笔记')
  await started
  const [asked] = requestsIn(lastPrompt)
  assert.equal(await bridge.cancel(), true)
  await running
  assert.deepEqual([requests.store.get(asked!.id)?.status, requests.store.get(asked!.id)?.failure], ['failed', 'cancelled'])
  assert.equal((await requests.decide({ requestId: asked!.id, sessionId, plan: { goals: [{ goal: '笔记', disposition: 'delegate' }], actions: [{ kind: 'start', brief: '写笔记' }] } })).accepted, false)
})

test('MCP servers go to viva-mcp over the single host channel (with child.send used only once for viva_launch)', async () => {
  const sent: AppToMcp[] = []
  const events: BridgeEvent[] = []
  let opened = 0
  const servers: McpServerEntry[] = [{ name: 'mail', entry: { transport: 'stdio', command: '/bin/mail-mcp', args: [], env: { MAIL_KEY: 'k' } } }]
  const { bridge, hostPeer, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: event => events.push(event),
    mcpServers: () => servers,
    hostFactory: peer => {
      peer.onNotification('plugin.message', raw => {
        const frame = appToMcpOf(raw)
        if (frame) sent.push(frame)
      })
      return {
        ...scriptedAgent([])(peer),
        async newSession() { opened += 1; return { sessionId: SESSION, configOptions: MODEL_OPTIONS } },
      }
    },
  })
  await bridge.start()
  assert.equal(opened, 1)
  assert.equal(child().sentMessages.length, 1, 'child.send is used once at boot for viva_launch')
  assert.equal(objectOf(child().sentMessages[0])?.type, 'viva_launch')

  hostPeer.notify('plugin.message', { type: 'mcp_ready', version: 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [{ type: 'mcp_servers', version: 1, servers }], 'the plugin gets them when it starts')
  servers.push({ name: 'docs', entry: { transport: 'streamable-http', url: 'https://mcp.example/mcp', headers: {} } })
  bridge.applyMcp()
  await new Promise(resolve => setImmediate(resolve))
  const latest = sent.at(-1)
  assert.ok(latest?.type === 'mcp_servers')
  assert.deepEqual(latest.servers.map(server => server.name), ['mail', 'docs'], 'and again on a change, no session reopened')
  assert.equal(opened, 1)
  bridge.restartMcp('mail')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent.at(-1), { type: 'mcp_restart', version: 1, name: 'mail' })
  assert.equal(child().sentMessages.length, 1, 'no runtime plugin message ever touches child.send')

  hostPeer.notify('plugin.message', {
    type: 'mcp_status',
    version: 1,
    servers: [
      { name: 'mail', state: 'connected', error: '', tools: 2 },
      { name: 'docs', state: 'reconnecting', error: 'timed out', tools: 0 },
      { name: 'old', state: 'failed', error: 'gave up', tools: 0 },
    ],
  })
  hostPeer.notify('plugin.message', { type: 'mcp_status', version: 1, servers: [{ name: 'bad name!', state: 'connected', error: '', tools: 0 }] })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events.filter(event => event.type === 'mcp_status').map(event => event.mcp), [
    { active: ['mail'], connecting: [{ name: 'docs', reason: 'timed out' }], dropped: [{ name: 'old', reason: 'gave up' }] },
  ], 'a malformed status is not taken')
  child().exit(0)
  await bridge.dispose()
})

test('dsh bridge tracks memoryOwnerPid and change notices over the single host channel and resets PID on unavailable/exit', async t => {
  const states: string[] = []
  const changes: Array<{ epoch: string, revision: number }> = []
  const { bridge, hostPeer, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: () => {},
    memoryStateChanged: state => states.push(`${state.state}:${state.pid ?? 'none'}`),
    memoryNotice: notice => changes.push({ epoch: notice.epoch, revision: notice.revision }),
    hostFactory: scriptedAgent([]),
  })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  await bridge.start()
  assert.equal(bridge.memoryOwnerPid(), null)

  hostPeer.notify('plugin.message', {
    type: 'memory_owner_state',
    protocol: MEMORY_HOST_PROTOCOL,
    epoch: 'e-1',
    state: 'ready',
    revision: 3,
    coreEpoch: 1,
    pid: 42424,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bridge.memoryOwnerPid(), 42424)
  assert.equal(bridge.memory.ready(), true)

  hostPeer.notify('plugin.message', {
    type: 'memory_owner_change',
    protocol: MEMORY_HOST_PROTOCOL,
    epoch: 'e-1',
    revision: 4,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes, [{ epoch: 'e-1', revision: 4 }])

  hostPeer.notify('plugin.message', {
    type: 'memory_owner_state',
    protocol: MEMORY_HOST_PROTOCOL,
    epoch: 'e-1',
    state: 'unavailable',
    revision: 4,
    coreEpoch: 1,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bridge.memoryOwnerPid(), null)
  assert.equal(bridge.memory.ready(), false)
  assert.deepEqual(states, ['ready:42424', 'unavailable:none'])
})

test('pre-send memory frame failures release readBatch execution slots immediately instead of wedging MemoryReadBusy', async t => {
  const { bridge, backendPeer, hostPeer, child } = createScriptedBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    cwd: '/work',
    emit: () => {},
    hostFactory: peer => {
      peer.onNotification('plugin.message', raw => {
        const msg = objectOf(raw)
        if (msg?.type === 'memory_host_request' && typeof msg.requestId === 'string') {
          peer.notify('plugin.message', {
            type: 'memory_host_result',
            protocol: MEMORY_HOST_PROTOCOL,
            requestId: msg.requestId,
            epoch: 'e-1',
            ok: true,
            result: { items: [] },
          })
        }
      })
      return scriptedAgent([])(peer)
    },
  })
  t.after(async () => { child()?.exit(0); await bridge.dispose() })
  await bridge.start()

  hostPeer.notify('plugin.message', {
    type: 'memory_owner_state',
    protocol: MEMORY_HOST_PROTOCOL,
    epoch: 'e-1',
    state: 'ready',
    revision: 1,
    coreEpoch: 1,
    pid: 12345,
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(bridge.memory.ready(), true)

  // Inject synchronous pre-send failures on backendPeer.notify -> must reject with unsent: true and free the read slot.
  const realNotify = backendPeer.notify.bind(backendPeer)
  let failSend = true
  backendPeer.notify = ((method: string, params?: unknown, onFlushed?: (err?: Error | null) => void) => {
    if (failSend && method === 'plugin.message') {
      throw new Error('ERR_IPC_FRAME_TOO_LARGE')
    }
    return realNotify(method, params, onFlushed)
  }) as typeof backendPeer.notify

  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      bridge.memory.readBatch(read => read('listFiles', { args: [{ kind: 'digest' }] })),
      (err: Error & { unsent?: boolean }) => err.unsent === true,
    )
  }

  failSend = false
  // Subsequent normal readBatch succeeds cleanly with zero leaked slots.
  const ok = await bridge.memory.readBatch(read => read('listFiles', { args: [{ kind: 'digest' }] }))
  assert.deepEqual(ok, { items: [] })
})
