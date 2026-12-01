import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSteerChannel } from '../plugins/steer/lib/channel.ts'
import { createReportDesk, REPORT_SOURCE, TOKEN_MARK, type ReportAgent, type ReportMessage } from '../plugins/steer/lib/reports.ts'
import { interjection, createSteerDesk, NO_PLUGIN } from '../src/backend/steer-channel.ts'

test('steering accepts a full length user message inside its native request envelope', () => {
  const original = '甲'.repeat(20_000)
  const wire = interjection(`【请求 ID：request-1】\n用户原话：${original}\n\n<memory-delivery id="delivery-1" />`)
  let receive: (message: unknown) => void = () => {}
  const received: string[] = []
  createSteerChannel({ send: () => {}, on: (_: string, fn: typeof receive) => { receive = fn }, off: () => {} },
    (_session, text) => { received.push(text); return null }, () => {})
  receive({ type: 'steer', id: 'request', sessionId: 's', text: wire })
  assert.deepEqual(received, [wire])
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

test('the channel answers report_status requests in order; a request without valid parameters fails', async () => {
  const sent: Array<Record<string, unknown>> = []
  let onMessage: (message: unknown) => void = () => {}
  const { reports, state } = desk()
  state.nextTurn = [noted(T1)]
  createSteerChannel({ send: (message) => { sent.push(message as Record<string, unknown>) }, on: (_: string, fn: (message: unknown) => void) => { onMessage = fn }, off: () => {} },
    () => null, () => {}, reports)
  onMessage({ type: 'report_status', id: 'r1', sessionId: 's1', reportId: 't1:run-1', token: T1 })
  onMessage({ type: 'report_status', id: 'r2', sessionId: 's9', reportId: 't1:run-1', token: T1 })
  onMessage({ type: 'report_status', id: 'r3', sessionId: 's1', reportId: 't1:run-1', token: 'not-a-token' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual([...sent].sort((a, b) => String(a.id).localeCompare(String(b.id))), [
    { type: 'report_result', id: 'r1', status: 'pending' },
    { type: 'report_result', id: 'r2', status: 'none' },
    { type: 'report_result', id: 'r3', status: 'failed' },
  ])
})

test('the app\'s side: each reportStatus goes to its session, answered by the plugin or a timeout; notices carry their session', async () => {
  const sent: Array<Record<string, unknown>> = []
  const heard: Array<{ type: string, reportId: string, sessionId: string }> = []
  const steering = createSteerDesk({ send: (message) => { sent.push(message as Record<string, unknown>) }, sessionId: () => 's1', timeoutMs: 20, onReport: (event) => { heard.push(event) } })
  const asked = steering.reportStatus('s2', 't1:run-1', T1)
  assert.deepEqual([sent[0]!.type, sent[0]!.sessionId, sent[0]!.reportId, sent[0]!.token], ['report_status', 's2', 't1:run-1', T1])
  steering.receive({ type: 'report_result', id: sent[0]!.id, status: 'read' })
  assert.equal(await asked, 'read')
  assert.equal(await steering.reportStatus('s2', 't1:run-1', T1), NO_PLUGIN, 'no answer: the plugin is not there')
  steering.receive({ type: 'report_written', sessionId: 's2', reportId: 't1:run-1' })
  steering.receive({ type: 'report_read', sessionId: 's2', reportId: 't1:run-1' })
  steering.receive({ type: 'report_read', reportId: 't9:run-1' })
  assert.deepEqual(heard, [{ type: 'report_written', reportId: 't1:run-1', sessionId: 's2' }, { type: 'report_read', reportId: 't1:run-1', sessionId: 's2' }],
    'one without its session is ignored')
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

test('a stored session that cannot be read is answered failed, so the app tries again after a wait', async () => {
  const sent: Array<Record<string, unknown>> = []
  let onMessage: (message: unknown) => void = () => {}
  const reports = createReportDesk({ agentOf: () => null, stored: async () => { throw new Error('disk busy') }, send: () => {} })
  createSteerChannel({ send: (message) => { sent.push(message as Record<string, unknown>) }, on: (_: string, fn: (message: unknown) => void) => { onMessage = fn }, off: () => {} },
    () => null, () => {}, reports)
  onMessage({ type: 'report_status', id: 'r1', sessionId: 'old', reportId: 't1:run-1', token: T1 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(sent, [{ type: 'report_result', id: 'r1', status: 'failed' }])
})
