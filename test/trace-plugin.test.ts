import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { stepsFrom } from '../plugins/trace/lib/steps.ts'
import { CONTRACT_VERSION, openTraceDb } from '../plugins/trace/lib/store.ts'
import { readSessionTrace } from '../src/backend/dsh-log.ts'
import { DSH_TIMEOUT_MS, eventually, startHarness } from './fixtures/dsh-harness.ts'

/** The trace plugin: what it keeps from dsh's events, its store, and the app reading it instead of dsh's log. */
const event = (type: string, seq: number, data: object) => ({ type, seq, time: 1000 + seq, data })

test('steps keep thoughts and tool calls with their outcome, and full arguments for the detail view', () => {
  const steps = stepsFrom([
    event('user/message', 1, { content: [{ type: 'text', text: '你好' }] }),
    event('assistant/message', 2, { message: { content: [{ type: 'reasoning', text: '先看看文件' }, { type: 'text', text: '好的' }] } }),
    event('tool/call', 3, { callId: 'c1', name: 'read', arguments: '{"file_path":"a.md"}' }),
    event('tool/call', 4, { callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: 'b.md', content: 'x'.repeat(5000) }) }),
    event('tool/result', 5, { message: { toolCallId: 'c1', isError: false } }),
    event('tool/result', 6, { message: { toolCallId: 'c2', isError: true } }),
  ])
  assert.deepEqual(steps, [
    { seq: 2, at: 1002, kind: 'thought', text: '先看看文件' },
    { seq: 3, at: 1003, kind: 'tool', callId: 'c1', name: 'read', args: { file_path: 'a.md' }, status: 'completed', result: { content: undefined, error: undefined, meta: undefined } },
    { seq: 4, at: 1004, kind: 'tool', callId: 'c2', name: 'write', args: { file_path: 'b.md', content: 'x'.repeat(5000) }, status: 'failed', result: { content: undefined, error: undefined, meta: undefined } },
  ])
})

test('the store keeps steps per session, updates a finished tool, and refuses a newer contract', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'trace.db')
  const db = openTraceDb({ file })
  db.recordSteps('s-1', [{ seq: 3, at: 1003, kind: 'tool', callId: 'c1', name: 'read', args: {}, status: 'in_progress' }])
  db.recordSteps('s-1', [{ seq: 3, at: 1003, kind: 'tool', callId: 'c1', name: 'read', args: {}, status: 'completed' }])
  assert.deepEqual(db.stepsOf('s-1').map((step) => step.kind === 'tool' && step.status), ['completed'])
  const observer = new DatabaseSync(file)
  const versionBefore = Number((observer.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
  // Re-recording an unchanged settled step (as turn-stopping does after live session/event writes) performs zero page writes.
  db.recordSteps('s-1', [{ seq: 3, at: 1003, kind: 'tool', callId: 'c1', name: 'read', args: {}, status: 'completed' }])
  const versionAfter = Number((observer.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
  observer.close()
  assert.equal(versionAfter, versionBefore, 'identical step upsert skips redundant page rewrites')
  assert.deepEqual([db.hasSession('s-1'), db.hasSession('s-2'), db.stepsOf('s-1', 1000).length], [true, false, 0])
  db.close()

  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(CONTRACT_VERSION + 1), 'contract_version')
  raw.close()
  assert.throws(() => openTraceDb({ file }), /更新的版本/)
})

test('inside dsh the plugin records each turn, and the app reads it without dsh logs', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { userData, bridge, defer } = await startHarness(t)
  const agent = bridge()
  const { sessionId } = await agent.start()

  assert.ok(sessionId)
  await agent.prompt('查一下 张三')

  const db = openTraceDb({ file: path.join(userData, 'trace.db') })
  defer(() => db.close())
  await eventually(() => db.hasSession(sessionId))
  await eventually(() => db.callsOf(sessionId).length > 0)
  const recordedCall = db.callsOf(sessionId)[0]
  const recordedDetail = db.callOf(sessionId, recordedCall.turn, recordedCall.step)
  assert.ok(recordedDetail?.request && recordedDetail.request.messages.length > 0)
  assert.ok(recordedDetail.request.provider.length > 0)
  // The main conversation routes the request first (commit_route), then looks it up.
  const steps = db.stepsOf(sessionId)
  assert.deepEqual(steps.map((step) => step.kind === 'tool' && [step.kind, step.name, step.status]), [['tool', 'commit_route', 'completed'], ['tool', 'memory_recall', 'completed']])
  assert.ok(steps[1].kind === 'tool')
  assert.deepEqual(steps[1].args, { query: '张三' })
  const { trace, available } = await readSessionTrace({ dshHome: path.join(userData, 'no-dsh-here'), traceDb: db, sessionIds: [sessionId], until: Date.now() })
  assert.equal(available, true, 'no dsh log was needed')
  assert.deepEqual(Object.values(trace.tools).map((tool) => [tool.title, tool.status]), [['commit_route', 'completed'], ['memory_recall', 'completed']])
})

test('viva-trace records live steps during an active turn before turn-stopping fires', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-live-'))
  let cleanup: (() => void) | null = null
  let reader: ReturnType<typeof openTraceDb> | null = null
  let faultInjector: DatabaseSync | null = null
  let rawCheck: DatabaseSync | null = null
  t.after(() => {
    try { rawCheck?.close() } catch {}
    try { faultInjector?.close() } catch {}
    try { reader?.close() } catch {}
    try { cleanup?.() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'trace.db')
  const { apply } = await import('../plugins/trace/index.ts')

  const handlers = new Map<string, (arg1: unknown, arg2?: unknown) => void>()
  const fakeCtx = {
    effect: (fn: () => () => void) => { cleanup = fn() },
    on: (event: string, listener: (arg1: unknown, arg2?: unknown) => void) => { handlers.set(event, listener) },
  }
  apply(fakeCtx as never, { file }, {} as never)

  type FakeEvent = { seq: number, time: number, type: string, data: Record<string, unknown>, surfaceOp?: unknown }
  const history: FakeEvent[] = [
    { seq: 0, time: 100, type: 'turn/start', data: { turn: 1 } },
  ]
  const session = {
    id: 'bg-live',
    eventAt: (seq: number) => history.find(item => item.seq === Number(seq)),
  }
  const emitEvent = (ev: FakeEvent) => {
    history.push(ev)
    handlers.get('session/event')!(session, ev)
  }

  emitEvent({ seq: 1, time: 101, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '先跑测试' }] } } })
  emitEvent({ seq: 2, time: 102, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"npm test"}' } })
  await Promise.resolve()

  reader = openTraceDb({ file })
  // Even if DSH crashes right here without agent/turn-stopping, both steps are already committed in trace.db on the microtask tick.
  assert.deepEqual(reader.stepsOf('bg-live').map(step => [step.kind, step.seq, step.kind === 'tool' ? step.status : step.text]), [
    ['thought', 1, '先跑测试'],
    ['tool', 2, 'in_progress'],
  ])

  const fullOutput = `HEAD_LINE\n${'MIDDLE_DIAGNOSTIC_'.repeat(300)}\nTAIL_LINE`
  emitEvent({ seq: 3, time: 105, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: fullOutput }] } } })
  handlers.get('session/flush')!(session)
  assert.deepEqual(reader.stepsOf('bg-live').map(step => step.kind === 'tool' ? [step.seq, step.status] : [step.seq, step.kind]), [
    [1, 'thought'],
    [2, 'completed'],
  ])

  // Later-turn DSH context compaction emits surface replacement events referencing the earlier turn/toolCallId;
  // viva-trace must keep the original user-inspectable tool result and thoughts intact.
  emitEvent({ seq: 4, time: 200, type: 'turn/start', data: { turn: 2 } })
  emitEvent({
    seq: 5, time: 201, type: 'tool/result',
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
    data: { turn: 1, step: 1, message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'HEAD_LINE\n...[trimmed]...\nTAIL_LINE' }] } },
  })
  emitEvent({
    seq: 6, time: 202, type: 'assistant/message',
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
    data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '被压缩摘要不应新增步骤' }] } },
  })
  await Promise.resolve()
  const afterCompaction = reader.stepsOf('bg-live')
  assert.equal(afterCompaction.length, 2, 'replacement surface events never add duplicate steps')
  const toolStep = afterCompaction[1]
  assert.ok(toolStep?.kind === 'tool')
  assert.deepEqual(toolStep.result?.content, [{ type: 'text', text: fullOutput }], 'compaction replacement never overwrites original full tool result')

  // Transient SQLite failure on initial tool/call flush followed by cancellation (no agent/turn-stopping) retains and commits the step on session/flush.
  faultInjector = new DatabaseSync(file)
  faultInjector.exec(`CREATE TRIGGER fail_once BEFORE INSERT ON steps WHEN NEW.seq = 10 BEGIN SELECT RAISE(ABORT, 'simulated transient fault'); END`)
  emitEvent({ seq: 10, time: 300, type: 'tool/call', data: { turn: 2, step: 1, callId: 'call-cancel', name: 'bash', arguments: '{"command":"sleep 30"}' } })
  await Promise.resolve()
  assert.equal(reader.stepsOf('bg-live').some(s => s.seq === 10), false, 'initial flush failed transiently')

  faultInjector.exec('DROP TRIGGER fail_once')
  faultInjector.close()
  faultInjector = null
  emitEvent({
    seq: 11, time: 305, type: 'tool/result', surfaceOp: 'append',
    data: { turn: 2, step: 1, message: { toolCallId: 'call-cancel', isError: true, content: [{ type: 'text', text: '[AbortError] Cancelled' }] }, error: { name: 'AbortError', code: 'ABORTED' } },
  })
  await Promise.resolve()
  const recovered = reader.stepsOf('bg-live').find(s => s.seq === 10)
  assert.ok(recovered?.kind === 'tool', 'retained call+settle auto-flushes on microtask without session/flush or turn-stopping')
  assert.equal(recovered.status, 'failed')

  rawCheck = new DatabaseSync(file)
  const metaRows = rawCheck.prepare('SELECT seq, status, name, meta FROM step_meta WHERE session_id = ? ORDER BY seq').all('bg-live')
  assert.deepEqual(metaRows.map(row => [row.seq, row.status, row.name, row.meta]), [
    [2, 'completed', 'bash', ''],
    [10, 'failed', 'bash', 'ABORTED'],
  ])
})

test('viva-trace skips publishing live model call events while an erasure hold fences the session', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-hold-pub-'))
  let cleanup: (() => void) | null = null
  let eraser: ReturnType<typeof openTraceDb> | null = null
  t.after(() => {
    try { eraser?.close() } catch {}
    try { cleanup?.() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'trace.db')
  eraser = openTraceDb({ file })
  eraser.eraseSessionRequests('hold-pub', ['s-held'])

  return import('../plugins/trace/index.ts').then(({ apply }) => {
    const handlers = new Map<string, (arg1: unknown, arg2?: unknown) => void>()
    const published: unknown[] = []
    const fakeCtx = {
      effect: (fn: () => () => void) => { cleanup = fn() },
      on: (event: string, listener: (arg1: unknown, arg2?: unknown) => void) => { handlers.set(event, listener) },
    }
    apply(fakeCtx as never, { file }, { send: (msg: unknown) => { published.push(msg) } } as never)
    const frozenConfig = Object.freeze({ provider: 'deepseek', model: 'deepseek-v4' })
    const frozenTools = Object.freeze([])
    const frozenMessages = [Object.freeze({ role: 'user', content: 'secret' })]
    const fakeAgent = {
      session: {
        id: 's-held',
        requestHeader: () => ({ config: frozenConfig, tools: frozenTools }),
        requestContext: () => ({ provider: 'deepseek', model: 'deepseek-v4' }),
        deriveMessages: () => frozenMessages,
      },
    }
    handlers.get('agent/assistant-stream')!({ agent: fakeAgent, frame: { type: 'start', turn: 1, step: 1 } })
    assert.deepEqual(published, [], 'fenced session emits no phantom trace_model_call live events')
    assert.deepEqual(eraser!.callsOf('s-held'), [])
  })
})
