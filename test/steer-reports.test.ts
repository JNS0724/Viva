import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyHost } from '../plugins/host/index.ts'
import { createReportDesk, REPORT_SOURCE, TOKEN_MARK, type ReportAgent, type ReportMessage } from '../plugins/host/lib/reports.ts'
import { createDshBridge } from '../src/backend/dsh-bridge.ts'
import { interjection, MAX_STEER_WIRE_CHARS, NO_PLUGIN, parseSteerSource } from '../src/shared/steer.ts'
import { createFakeHostChild, createInMemoryHostIpc } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'

test('steering accepts a full length user message inside its native request envelope and validates steer sources', () => {
  const original = '甲'.repeat(20_000)
  const wire = interjection(`【请求 ID：request-1】\n用户原话：${original}\n\n<memory-delivery id="delivery-1" />`)
  assert.equal(wire.length <= MAX_STEER_WIRE_CHARS, true)
  assert.equal(parseSteerSource(undefined, wire), undefined)
  const start = wire.indexOf(original)
  assert.deepEqual(
    parseSteerSource({ kind: 'viva-main-human-steer', sourceId: 'src-1', conversationId: 'conv-1', humanSpans: [{ start, end: start + original.length }] }, wire),
    { kind: 'viva-main-human-steer', sourceId: 'src-1', conversationId: 'conv-1', humanSpans: [{ start, end: start + original.length }] },
  )
  assert.equal(parseSteerSource({ kind: 'viva-main-human-steer', humanSpans: [{ start: 0, end: wire.length + 1 }] }, wire), null)
  assert.equal(parseSteerSource({ kind: 'unknown-source' }, wire), null)
})

const T1 = 'a'.repeat(32)
const T2 = 'b'.repeat(32)
const legacySteered = (reportId: string, token: string): ReportMessage => ({ source: { kind: REPORT_SOURCE, reportId, token }, content: [{ type: 'text', text: '【后台任务结束】' }] })
const noted = (...tokens: string[]): ReportMessage => ({ source: { kind: 'user' }, content: [{ type: 'text', text: tokens.map((token) => `${TOKEN_MARK}${token}`).join('\n') }] })
const said = (text: string): ReportMessage => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

function agent({ status = 'running', flushes = true } = {}) {
  const state = { status, nextStep: [] as ReportMessage[], nextTurn: [] as ReportMessage[], history: [] as ReportMessage[], flushes }
  const view: ReportAgent = {
    get status() { return state.status },
    inbox: { get nextStep() { return state.nextStep }, get nextTurn() { return state.nextTurn } },
    history: () => state.history,
    flush: async () => state.flushes,
  }
  return { state, view }
}

function desk(options?: Parameters<typeof agent>[0]) {
  const a = agent(options)
  const b = agent(options)
  const sent: Array<{ type: string, sessionId: string, reportId: string }> = []
  const reports = createReportDesk({ agentOf: (sessionId) => (sessionId === 's1' ? a.view : sessionId === 's2' ? b.view : null), send: (message) => { sent.push(message) } })
  return { reports, sent, state: a.state, other: b.state }
}

test('status tracks inbox pending, flushed read, and legacy viva-report history entries', async () => {
  const { reports, state } = desk()
  assert.equal(await reports.status('s1', 't1:run-1', T1), 'none')
  state.nextTurn = [noted(T1)]
  assert.equal(await reports.status('s1', 't1:run-1', T1), 'pending', 'waiting in inbox')
  state.nextTurn = []
  state.history = [legacySteered('t1:run-1', T1)]
  assert.equal(await reports.status('s1', 't1:run-1', T1), 'read', 'legacy viva-report in history, flushed')
  assert.equal(await reports.status('s9', 't1:run-1', T1), 'none', 'no agent or stored session')

  const unflushed = desk({ flushes: false })
  unflushed.state.history = [noted(T1)]
  assert.equal(await unflushed.reports.status('s1', 't1:run-1', T1), 'pending')
})

test('a note in a turn the app opened is known by the report\'s token, once the app gave it for that session', async () => {
  const { reports, sent } = desk()
  await reports.written('s1', noted(T1))
  assert.deepEqual(sent, [], 'a token the app never gave: no report')
  await reports.status('s1', 't1:run-1', T1)
  await reports.status('s1', 't2:run-1', T2)
  await reports.written('s1', noted(T1, T2))
  assert.deepEqual(sent.map(({ type, sessionId, reportId }) => `${type} ${sessionId} ${reportId}`),
    ['report_written s1 t1:run-1', 'report_written s1 t2:run-1', 'report_read s1 t1:run-1', 'report_read s1 t2:run-1'],
    'written said at once (the window shows it where it came), read once flushed')
})

test('words that name a report, or a token given to another session, are no report', async () => {
  const { reports, sent, state } = desk()
  await reports.status('s2', 't1:run-1', T1)
  await reports.written('s1', noted(T1))
  assert.deepEqual(sent, [], 's1 was never given that token')
  state.history = [said('回报编号：t1:run-1'), said(`看这个：${TOKEN_MARK}${'c'.repeat(32)}`)]
  assert.equal(await reports.status('s1', 't1:run-1', T1), 'none', 'a report id or another token in the user\'s words: not this report')
  state.history = [legacySteered('t1:run-1', T2)]
  assert.equal(await reports.status('s1', 't1:run-1', T1), 'none', 'legacy steered under another token: not this one')
})

test('written but not flushed: said written, no confirmation of its reading yet', async () => {
  const quiet = desk({ flushes: false })
  await quiet.reports.status('s1', 't1:run-1', T1)
  await quiet.reports.written('s1', noted(T1))
  assert.deepEqual(quiet.sent, [{ type: 'report_written', sessionId: 's1', reportId: 't1:run-1' }])
})

test('discarded from the inbox, or taken by a step that never wrote it: lost is said; taken and written: not', async () => {
  const { reports, sent, state } = desk()
  const T3 = 'd'.repeat(32)
  for (const [id, token] of [['t1:run-1', T1], ['t2:run-1', T2], ['t3:run-1', T3]] as const) await reports.status('s1', id, token)
  reports.discarded('s1', noted(T1))
  reports.taken('s1', noted(T2))
  assert.equal(await reports.status('s1', 't2:run-1', T2), 'pending', 'taken by a step: pending')
  reports.taken('s1', noted(T3))
  state.history = [noted(T3)]
  reports.idle('s1')
  assert.deepEqual(sent.map(({ type, reportId }) => `${type} ${reportId}`), ['report_dropped t1:run-1', 'report_dropped t2:run-1'])
  assert.equal(await reports.status('s1', 't2:run-1', T2), 'none', 'lost: to be sent again')
})

test('viva-host session.steer and report.status RPCs handle valid, idle, missing, invalid, throwing, disk-error, and disconnected cases', async t => {
  const ctx = new Context()
  const steered: Array<[string, string]> = []
  let agentStatus: 'running' | 'idle' = 'running'
  let steerThrows = false
  let diskThrows = false

  const liveAgent = {
    get status() { return agentStatus },
    session: {
      id: 's1',
      snapshotEvents: () => [],
    },
    inbox: {
      nextStep: [] as ReportMessage[],
      nextTurn: [noted(T1)] as ReportMessage[],
    },
    steer(msg: { content: Array<{ text?: string }> }) {
      if (steerThrows) throw new Error('closing')
      steered.push(['s1', msg.content[0]?.text ?? ''])
    },
  }

  ctx.provide('agents')
  ctx.provide('llm')
  ctx.provide('sessionPersistence')
  ctx.provide('sessions')
  Object.assign(ctx, {
    agents: {
      get: (id: unknown) => (String(id) === 's1' ? liveAgent : undefined),
    },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveCallConfig: () => ({}),
    },
    sessionPersistence: {
      stat: async () => undefined,
      open: async (id: unknown) => {
        if (diskThrows) throw new Error('disk busy')
        if (String(id) === 's9') {
          throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError' })
        }
        return {
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    },
    sessions: {
      get: () => undefined,
      flush: async () => true,
    },
  })

  const { ipcFactory, backendPeer, hostPeer } = createInMemoryHostIpc()
  applyHost(ctx, {}, { port: new EventEmitter() as unknown as NodeJS.Process, peer: hostPeer })
  ctx.vivaHost.setStreamGate(() => true)
  ctx.vivaHost.registerRoutingHandlers({
    onBind: () => true,
    isBound: () => true,
    onForeground: () => {},
    onRouteTask: async () => ({ ok: false }),
  })

  const events: Array<Record<string, unknown>> = []
  let child: ReturnType<typeof createFakeHostChild> | undefined
  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    profile: 'viva',
    cwd: '/work',
    ipcFactory,
    spawnFn: (() => {
      child = createFakeHostChild()
      return child
    }) as never,
    emit: ev => events.push(ev),
  })
  t.after(async () => {
    child?.exit(0)
    await bridge.dispose()
    await ctx.fiber?.dispose()
  })

  // Unstarted bridge answers NO_PLUGIN immediately without hanging.
  assert.deepEqual(await bridge.steer('早了'), { ok: false, reason: NO_PLUGIN, delivery: 'not-sent' })
  assert.equal(await bridge.reportStatus('s1', 't1:run-1', T1), NO_PLUGIN)

  // Override host.initialize & session.create on hostPeer for bridge.start() -> 's1'
  hostPeer.onRequest('session.create', async () => ({
    sessionId: 's1',
    configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm', options: [] }],
  }))
  await bridge.start()

  assert.deepEqual(await bridge.steer('改成英文'), { ok: true })
  assert.equal(steered.length, 1)
  assert.match(steered[0]![1], /改成英文/)

  agentStatus = 'idle'
  assert.deepEqual(await bridge.steer('晚了'), { ok: false, reason: 'idle' })

  agentStatus = 'running'
  steerThrows = true
  assert.deepEqual(await bridge.steer('崩了'), { ok: false, reason: 'failed' })
  steerThrows = false

  // Malformed raw RPC calls are answered with invalid/failed, never crashing the host.
  assert.deepEqual(await backendPeer.request('session.steer', { sessionId: 's1', text: '   ' }), { ok: false, reason: 'invalid' })
  assert.deepEqual(await backendPeer.request('session.steer', { sessionId: 'missing-sid', text: 'hi' }), { ok: false, reason: 'missing' })
  assert.deepEqual(await backendPeer.request('session.steer', { sessionId: 's1', text: 'hi', source: { kind: 'bad' } }), { ok: false, reason: 'failed' })

  // report.status RPC covers pending, none, invalid token -> failed, and storage I/O error -> failed.
  assert.equal(await bridge.reportStatus('s1', 't1:run-1', T1), 'pending')
  assert.equal(await bridge.reportStatus('s9', 't1:run-1', T1), 'none')
  assert.equal(await bridge.reportStatus('s1', 't1:run-1', 'not-a-token'), 'failed')
  diskThrows = true
  assert.equal(await bridge.reportStatus('old-stored', 't1:run-1', T1), 'failed')

  // report.event notifications forward valid events and drop malformed ones lacking sessionId.
  hostPeer.notify('report.event', { type: 'report_written', sessionId: 's2', reportId: 't1:run-1' })
  hostPeer.notify('report.event', { type: 'report_read', sessionId: 's2', reportId: 't1:run-1' })
  hostPeer.notify('report.event', { type: 'report_read', reportId: 't9:run-1' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(
    events.filter(ev => String(ev.type).startsWith('report_')),
    [
      { type: 'report_written', reportId: 't1:run-1', sessionId: 's2' },
      { type: 'report_read', reportId: 't1:run-1', sessionId: 's2' },
    ],
  )
})

test('a session no agent holds now is read as stored: there, read; not there, or no such session, lost there', async () => {
  const sent: unknown[] = []
  const store: Record<string, ReportMessage[]> = { old: [noted(T1), said('其他的话')] }
  const reports = createReportDesk({
    agentOf: () => null,
    stored: async (sessionId) => {
      if (sessionId === 'broken') throw new Error('disk')
      return store[sessionId] ?? null
    },
    send: (message) => { sent.push(message) },
  })
  assert.equal(await reports.status('old', 't1:run-1', T1), 'read', 'in its stored history')
  assert.equal(await reports.status('old', 't2:run-1', T2), 'none', 'not there: lost there')
  assert.equal(await reports.status('gone', 't1:run-1', T1), 'none', 'no such session')
  await assert.rejects(reports.status('broken', 't1:run-1', T1), /disk/, 'it cannot be read: an error, for the app to try again later')
})
