import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChildProcess, spawn } from 'node:child_process'
import { createDshBridge } from '../src/backend/dsh-bridge.ts'
import { createConversationSession } from '../src/backend/conversation-session.ts'
import { openHistoryDb } from '../src/backend/history-db.ts'
import type { AgentInfo } from '../src/shared/agent-info.ts'
import { decodeAgentEvent } from '../src/renderer/agent-event-decoder.ts'
import { createConversationIngress } from '../src/renderer/conversation-ingress.ts'
import { createEventActions, type EventEnvelope } from '../src/renderer/agent-event-actions.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import { createFakeHostChild, createInMemoryHostIpc } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'

type State = ReturnType<typeof reduce>

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('a routing bind arriving after its session retires cannot prompt the closed session', { timeout: 5000 }, async () => {
  const entered = deferred()
  const releaseBind = deferred()
  const retired = deferred()
  const calls: string[] = []
  let serial = 0
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  const child = createFakeHostChild()
  hostPeer.onRequest('host.initialize', async () => ({ imagePromptEnabled: false, canResume: false }))
  hostPeer.onRequest('session.create', async () => ({ sessionId: `session-${++serial}`, configOptions: [] }))
  hostPeer.onRequest('session.cancel', async () => ({}))
  hostPeer.onRequest('routing.foreground', async () => ({}))
  hostPeer.onRequest('routing.bind', async () => {
    entered.resolve()
    await releaseBind.promise
    return {}
  })
  hostPeer.onRequest('session.close', async raw => {
    const { sessionId } = raw as { sessionId: string }
    calls.push(`close:${sessionId}`)
    retired.resolve()
    return {}
  })
  hostPeer.onRequest('session.prompt', async raw => {
    const { sessionId } = raw as { sessionId: string }
    calls.push(`prompt:${sessionId}`)
    return { stopReason: 'end_turn', finalReply: false }
  })

  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/fixture/dsh',
    profile: 'viva',
    cwd: process.cwd(),
    env: {},
    spawnFn: (() => child as unknown as ChildProcess) as typeof spawn,
    ipcFactory,
    emit: () => {},
  })
  try {
    await bridge.start()
    const pending = bridge.prompt('Analyze the repository')
    await entered.promise
    await bridge.newSession()
    await retired.promise
    releaseBind.resolve()
    await pending
    assert.ok(calls.includes('close:session-1'))
    assert.equal(calls.some(call => call.startsWith('prompt:')), false)
  } finally {
    child.exit(0)
    await bridge.dispose()
  }
})

for (const failure of [false, true]) test(`foreground ${failure ? 'error' : 'completion'} retains the originating history segment`, async () => {
  const entered = deferred()
  const finish = deferred()
  const old = { conversationId: 'old', sessionId: 'reused-session' }
  let context = old
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  const child = createFakeHostChild()
  const events: Array<{ type: string, [field: string]: unknown }> = []

  hostPeer.onRequest('host.initialize', async () => ({ imagePromptEnabled: false, canResume: false }))
  hostPeer.onRequest('session.create', async () => ({ sessionId: old.sessionId, configOptions: [] }))
  hostPeer.onRequest('session.cancel', async () => ({}))
  hostPeer.onRequest('routing.foreground', async () => ({}))
  hostPeer.onRequest('routing.bind', async () => ({}))
  hostPeer.onRequest('session.prompt', async () => {
    entered.resolve()
    await finish.promise
    hostPeer.notify('session.update', {
      sessionId: old.sessionId,
      update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'start' },
    })
    hostPeer.notify('session.update', {
      sessionId: old.sessionId,
      update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'settle', blocks: [{ type: 'text', text: 'original answer' }] },
    })
    if (failure) throw new Error('original prompt failed')
    return { stopReason: 'end_turn', finalReply: true }
  })

  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/fixture/dsh',
    profile: 'viva',
    cwd: process.cwd(),
    env: {},
    spawnFn: (() => child as unknown as ChildProcess) as typeof spawn,
    ipcFactory,
    conversationContext: () => context,
    emit: event => { events.push(event) },
  })
  try {
    await bridge.start()
    const asked = bridge.prompt('hello')
    await entered.promise
    context = { conversationId: 'new', sessionId: old.sessionId }
    finish.resolve()
    await asked
    const pieces = events.filter(event => event.type === 'update' || event.type === 'turn_end' || event.type === 'error')
    assert.deepEqual(pieces.map(event => event.type), ['update', failure ? 'error' : 'turn_end'])
    assert.deepEqual(pieces.map(event => event.context), [old, old])
    const before = events.length
    hostPeer.notify('session.update', {
      sessionId: old.sessionId,
      update: { sessionUpdate: 'viva_stream', key: 'late', kind: 'settle', blocks: [{ type: 'text', text: 'unowned late answer' }] },
    })
    await hostPeer.request('permission.request', { sessionId: old.sessionId, toolCall: { toolCallId: 'late', title: 'late' }, options: [] })
    assert.equal(events.length, before)
  } finally {
    child.exit(0)
    await bridge.dispose()
  }
})

test('a cold MCP reattachment publishes the reconciled context before its next foreground answer', async t => {
  const db = openHistoryDb({ file: ':memory:' })
  t.after(() => db.close())
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  const child = createFakeHostChild()
  let serial = 0

  hostPeer.onRequest('host.initialize', async () => ({ imagePromptEnabled: false, canResume: false }))
  hostPeer.onRequest('session.create', async () => ({ sessionId: `session-${++serial}`, configOptions: [] }))
  hostPeer.onRequest('session.cancel', async () => ({}))
  hostPeer.onRequest('session.close', async () => ({}))
  hostPeer.onRequest('routing.foreground', async () => ({}))
  hostPeer.onRequest('routing.bind', async () => ({}))
  hostPeer.onRequest('session.prompt', async raw => {
    const { sessionId } = raw as { sessionId: string }
    hostPeer.notify('session.update', { sessionId, update: { sessionUpdate: 'viva_stream', key: 'k-reload', kind: 'start' } })
    hostPeer.notify('session.update', {
      sessionId,
      update: { sessionUpdate: 'viva_stream', key: 'k-reload', kind: 'settle', blocks: [{ type: 'text', text: 'answer after reload' }] },
    })
    return { stopReason: 'end_turn', finalReply: true }
  })

  let state: State = initialState
  let view: AgentInfo = { mode: 'connecting', cwd: process.cwd(), model: '' }
  const map = createEventActions()
  const ingress = createConversationIngress<EventEnvelope>({
    current: () => ({ pending: false, context: { conversationId: state.conversationId ?? state.info.conversationId ?? null, sessionId: state.info.sessionId ?? null } }),
    deliver: event => { const action = map(event); if (action) state = reduce(state, action) },
  })
  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/fixture/dsh',
    profile: 'viva',
    cwd: process.cwd(),
    env: {},
    spawnFn: (() => child as unknown as ChildProcess) as typeof spawn,
    ipcFactory,
    conversationContext: id => { const context = sessions.context(); return context.sessionId === id ? context : { conversationId: null, sessionId: id } },
    emit: value => { const event = decodeAgentEvent(value); if (event) ingress.receive(event) },
  })
  const sessions = createConversationSession({
    history: () => db,
    agent: () => bridge,
    info: () => view,
    setInfo: value => { view = value },
    isBusy: () => false,
    folderExists: () => true,
    selectedModel: () => null,
    changed: () => {},
  })
  sessions.open(process.cwd())
  try {
    view = sessions.ready(await bridge.start(), process.cwd())
    state = reduce(state, { type: 'new_session', info: view })
    const segment = sessions.current().id
    await sessions.withSelection(async selection => {
      const info = await selection.reloadAgent()
      ingress.receive({ type: 'config', info })
    })
    assert.equal(sessions.current().id, segment)
    assert.equal(sessions.current().sessionId, 'session-2')
    assert.equal(state.info.sessionId, 'session-2')
    state = reduce(state, { type: 'user_prompt', text: 'hello', at: 1 })
    await bridge.prompt('hello')
    assert.deepEqual(state.messages.map(message => message.text), ['hello', 'answer after reload'])
    assert.equal(state.phase, 'idle')
  } finally {
    child.exit(0)
    await bridge.dispose()
  }
})
