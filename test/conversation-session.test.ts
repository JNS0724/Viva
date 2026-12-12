import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createConversationSession, type ConversationInfo, type StartedConversation } from '../src/backend/conversation-session.ts'
import { openHistoryDb } from '../src/backend/history-db.ts'
import { ResumeError } from '../src/backend/resume-failure.ts'
import { openAppDb } from '../src/backend/app-db.ts'
import { createEffects, type Outcome } from '../src/backend/effects.ts'
import { checkedIpc } from '../src/shared/ipc-contract.ts'
import { registerHistoryIpc } from '../src/backend/history-ipc.ts'
import { registerRewindIpc } from '../src/backend/rewind-ipc.ts'

type Runtime = NonNullable<ReturnType<Parameters<typeof createConversationSession>[0]['agent']>>
const started = (sessionId = 'new', cwd = '/work'): StartedConversation => ({ mode: 'live', model: 'local', cwd, sessionId, resumed: false })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function harness(t: TestContext, overrides: Partial<Runtime> = {}, saved = false) {
  const db = openHistoryDb({ file: ':memory:' })
  t.after(() => db.close())
  const seed = db.create({ sessionId: 'old', cwd: '/work' })
  if (saved) db.save(seed, [{ role: 'user', text: 'saved words', receipt: null }])
  const calls: string[] = []
  const runtime: Runtime = {
    reloadSession: async () => { calls.push('reload'); return started('reloaded') },
    switchSession: async (id, cwd) => { calls.push(`switch:${id}`); return { ...started(id ?? 'fresh', cwd), resumed: Boolean(id) } },
    fork: async request => { calls.push('fork'); return { ok: true, info: started('forked', request.cwd) } },
    ...overrides,
  }
  let live: Runtime | null = runtime, view: ConversationInfo = started('old'), busy = false, changed = 0
  let onChanged = () => {}
  let savedHistory = true
  const sessions = createConversationSession({
    history: () => db, agent: () => live, info: () => view, setInfo: value => { view = value },
    isBusy: () => busy, folderExists: dir => dir !== '/gone', flushHistory: () => savedHistory, changed: () => { changed++; onChanged() },
  })
  sessions.open('/work')
  if (!saved) sessions.select(seed)
  return { db, sessions, calls, runtime, view: () => view, changed: () => changed,
    busy: (value: boolean) => { busy = value }, live: (value: Runtime | null) => { live = value },
    savedHistory: (value: boolean) => { savedHistory = value }, onChanged: (run: () => void) => { onChanged = run },
    switchAgent: (id: string | null, cwd?: string | null, options?: { exactly?: boolean }) => sessions.withSelection(ops => ops.switchAgent(id, cwd, options)),
    forkBack: (request: { words: string, occurrence: number }) => sessions.withSelection(ops => ops.forkAgent(request)),
    reconcile: (value: StartedConversation, cwd: string) => { view = sessions.ready(value, cwd) },
  }
}

test('startup selects stored history and falls back only when its directory is gone', t => {
  const h = harness(t, {}, true)
  assert.equal(h.sessions.current().sessionId, 'old')
  assert.deepEqual(h.sessions.startingIn('/default'), { cwd: '/work', resumeSessionId: 'old' })
  h.sessions.select({ ...h.sessions.current(), cwd: '/gone' })
  assert.deepEqual(h.sessions.startingIn('/default'), { cwd: '/default', resumeSessionId: 'old' })
  assert.equal(h.sessions.cwd(), '/default')
})

test('readiness reconciles the same segment with the actual session and its remembered state', t => {
  const h = harness(t, {}, true), before = h.sessions.current()
  const info = h.sessions.ready(started('replacement'), '/next')
  assert.equal(h.sessions.current().id, before.id)
  assert.equal(h.sessions.current().sessionId, 'replacement')
  assert.equal(h.sessions.cwd(), '/next')
  assert.equal(info.remembersHistory, false, 'saved history is not automatically context in a fresh session')
  assert.equal(info.topicId, before.id)
  assert.equal(h.sessions.ready({ ...started('resumed'), resumed: true }, '/next').remembersHistory, true)
})

test('unsaved foreground history blocks preparation and clearing can be retried', async t => {
  const h = harness(t, {}, true)
  h.savedHistory(false)
  await assert.rejects(h.sessions.clearContext(() => assert.fail()), /尚未保存|could not be saved/u)
  assert.equal(h.sessions.current().sessionId, 'old')
  assert.equal(h.sessions.isChanging(), false)
  h.savedHistory(true)
  await h.sessions.clearContext(async (_, commit) => { commit('fresh'); return started('fresh') })
  assert.equal(h.sessions.current().sessionId, 'fresh')
})

test('clearing uses the active model without consulting stored preferences', async t => {
  const h = harness(t, {}, true)
  h.reconcile({ ...started('old'), modelValue: 'active-provider' }, '/work')
  await h.sessions.clearContext(async (model, commit) => {
    assert.equal(model, 'active-provider')
    commit('fresh')
    return started('fresh')
  })
})

test('foreground work rejects every destructive session transition', t => {
  const h = harness(t); h.busy(true)
  assert.throws(() => h.sessions.clearContext(assert.fail))
  assert.throws(() => h.switchAgent('other', '/other'))
  assert.throws(() => h.sessions.switchDirectory('/other'))
  assert.throws(() => h.forkBack({ words: 'old', occurrence: 0 }))
  assert.deepEqual(h.calls, [])
})

test('offline reading keeps recorded sessions; exact resume reports why it cannot proceed', async t => {
  const h = harness(t); h.live(null)
  const previous = h.sessions.current()
  const read = await h.switchAgent('recorded', '/other')
  assert.equal(read.sessionId, 'recorded'); assert.equal(read.resumed, false)
  assert.equal(h.sessions.current(), previous, 'the history operation selects its own stored segment')
  await assert.rejects(h.switchAgent('recorded', '/gone', { exactly: true }), (e: unknown) => e instanceof ResumeError && e.reason === 'missing-dir')
  await assert.rejects(h.switchAgent('recorded', '/other', { exactly: true }), (e: unknown) => e instanceof ResumeError && e.reason === 'unavailable')
})

test('resume failure preserves the segment and follows an explicit recovered session', async t => {
  const h = harness(t, { switchSession: async () => { throw new ResumeError('gone', 'gone', { sessionId: 'recovered', resumed: false }) } }, true)
  const previous = h.sessions.current()
  await assert.rejects(h.switchAgent('lost', '/other', { exactly: true }), ResumeError)
  assert.equal(h.sessions.current().id, previous.id)
  assert.equal(h.sessions.current().sessionId, 'recovered')
  assert.equal(h.sessions.cwd(), '/work')
  assert.equal(h.view().remembersHistory, false)
  assert.equal(h.sessions.isChanging(), false)
})

test('failed directory forks do not create a segment or change the directory or agent view', async t => {
  const h = harness(t, { fork: async () => ({ ok: false, reason: 'missing' }) }, true)
  const previous = h.sessions.current(), view = h.view()
  await assert.rejects(async () => h.sessions.switchDirectory('/other'))
  assert.equal(h.sessions.current(), previous); assert.equal(h.sessions.cwd(), '/work')
  assert.equal(h.view(), view); assert.equal(h.sessions.isChanging(), false)
})

test('a directory fork becomes a child only when its predecessor was saved', async t => {
  for (const saved of [true, false]) {
    const h = harness(t, {}, saved), previous = h.sessions.current()
    const info = await h.sessions.switchDirectory('/other')
    assert.equal(info.remembersHistory, true)
    assert.equal(h.sessions.current().parentId, saved ? previous.id : null)
    assert.equal(h.sessions.current().sessionId, 'forked')
    assert.equal(h.sessions.current().cwd, '/other')
    assert.equal(h.sessions.cwd(), '/other')
  }
})

test('offline directory changes preserve the saved parent without fabricating a live session', async t => {
  const h = harness(t, {}, true), previous = h.sessions.current(); h.live(null)
  const info = await h.sessions.switchDirectory('/other')
  assert.equal(h.sessions.current().parentId, previous.id)
  assert.equal(h.sessions.current().sessionId, null)
  assert.equal(info.conversationId, h.sessions.current().id)
  assert.equal(h.sessions.cwd(), '/other')
  await assert.rejects(h.sessions.clearContext(assert.fail))
})

test('MCP reload reconciles a replacement session before publishing config and releasing reports', async t => {
  const gate = deferred<StartedConversation>(), h = harness(t, { reloadSession: () => gate.promise }, true)
  const id = h.sessions.current().id, order: string[] = []
  h.onChanged(() => { order.push(`released:${h.sessions.context().sessionId}`) })
  const pending = h.sessions.withSelection(async ops => {
    const info = await ops.reloadAgent()
    assert.equal(h.sessions.isChanging(), true)
    assert.equal(info.conversationId, id)
    assert.equal(info.remembersHistory, false, 'cold replacement did not resume the saved timeline')
    order.push(`config:${info.sessionId}`)
    return info
  })
  assert.equal(h.sessions.isChanging(), true)
  gate.resolve(started('cold-replacement')); await pending
  assert.deepEqual(h.sessions.context(), { conversationId: id, sessionId: 'cold-replacement' })
  assert.equal(h.view().sessionId, 'cold-replacement')
  assert.deepEqual(order, ['config:cold-replacement', 'released:cold-replacement'])
  assert.equal(h.sessions.isChanging(), false)
})

test('MCP reload failure stays gated and a retired runtime cannot commit its replacement session', async t => {
  const gate = deferred<StartedConversation>(), h = harness(t, { reloadSession: () => gate.promise })
  const previous = h.sessions.context(), pending = h.sessions.withSelection(ops => ops.reloadAgent())
  h.live(null); gate.resolve(started('retired-result'))
  await assert.rejects(pending)
  assert.deepEqual(h.sessions.context(), previous)
  assert.equal(h.sessions.isChanging(), true)
  h.reconcile(started('reconciled'), '/work')
  assert.equal(h.sessions.isChanging(), false)
})

test('different transitions cannot overlap with a pending new topic', async t => {
  const gate = deferred<StartedConversation>(), h = harness(t, {})
  const pending = h.sessions.clearContext(async (_, commit) => { const opened = await gate.promise; commit(opened.sessionId!); return opened })
  await assert.rejects(async () => h.sessions.switchDirectory('/other'))
  await assert.rejects(h.switchAgent('other', '/other'))
  await assert.rejects(h.forkBack({ words: 'old', occurrence: 0 }))
  assert.deepEqual(h.calls, [])
  gate.resolve(started()); await pending
  await h.sessions.switchDirectory('/other')
  assert.deepEqual(h.calls, ['fork'])
})

test('a retired runtime cannot publish a late new topic or model result', async t => {
  const gate = deferred<StartedConversation>(), h = harness(t, {}, true)
  const previous = h.sessions.current(), pending = h.sessions.clearContext(async (_, commit) => { const opened = await gate.promise; commit(opened.sessionId!); return opened })
  h.live({ ...h.runtime }); gate.resolve(started('stale'))
  await assert.rejects(pending)
  assert.equal(h.sessions.current(), previous); assert.equal(h.view().sessionId, 'old')
  assert.equal(h.sessions.isChanging(), false)
  h.sessions.ready(started('reconnected'), '/work')
  assert.equal(h.sessions.isChanging(), false)
})

test('a late directory fork from a replaced process cannot change the selected topic', async t => {
  const gate = deferred<Awaited<ReturnType<Runtime['fork']>>>(), h = harness(t, { fork: () => gate.promise }, true)
  const previous = h.sessions.current(), pending = h.sessions.switchDirectory('/other')
  h.live({ ...h.runtime }); gate.resolve({ ok: true, info: started('stale', '/other') })
  await assert.rejects(pending)
  assert.equal(h.sessions.current(), previous); assert.equal(h.sessions.cwd(), '/work')
})

test('records are carried once, for the selected conversation only', t => {
  const h = harness(t), previous = h.sessions.current()
  h.sessions.carryNext(previous.id, 'saved context')
  assert.equal(h.sessions.takeCarried(), 'saved context'); assert.equal(h.sessions.takeCarried(), null)
  h.sessions.carryNext(previous.id, 'stale context'); h.live(null); h.sessions.reset()
  assert.equal(h.sessions.takeCarried(), null)
})


test('saving the selected conversation keeps its directory and one-time records', t => {
  const h = harness(t), before = h.sessions.current(), changed = h.changed()
  h.sessions.carryNext(before.id, 'context')
  h.sessions.select(h.db.save(before, [{ role: 'user', text: 'words', receipt: null }]))
  assert.equal(h.sessions.current().id, before.id); assert.equal(h.sessions.cwd(), '/work')
  assert.equal(h.sessions.takeCarried(), 'context'); assert.equal(h.changed(), changed + 1)
})

test('waiting effects resume after a committed new topic; a failed clear releases the original session', async t => {
  for (const fail of [false, true]) {
    const gate = deferred<StartedConversation>(), h = harness(t, {}, true)
    const app = openAppDb({ file: ':memory:' }), effects = createEffects({ db: app.db })
    t.after(() => { app.close() })
    const sent: string[] = []
    effects.runs('report', async entries => new Map(entries.map(entry => {
      const outcome: Outcome = h.sessions.isChanging() ? 'wait' : 'done'
      if (outcome === 'done') sent.push(h.sessions.current().id)
      return [entry.key, outcome]
    })))
    h.onChanged(() => { void effects.wake() })
    const pending = h.sessions.clearContext(async (_, commit) => { const opened = await gate.promise; commit(opened.sessionId!); return opened })
    effects.queue('report', 'task:run', {})
    await effects.wake(); assert.equal(effects.list().length, 1)
    if (fail) {
      gate.reject(new Error('unavailable')); await assert.rejects(pending)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(sent, [h.sessions.current().id])
    }
    else { gate.resolve(started()); await pending }
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(effects.list().length, 0)
    assert.deepEqual(sent, [h.sessions.current().id])
  }
})

test('history commit keeps effects away between the runtime switch and selecting its segment', async t => {
  const h = harness(t, {}, true), previous = h.sessions.current()
  const app = openAppDb({ file: ':memory:' }), effects = createEffects({ db: app.db })
  t.after(() => { app.close() })
  const sent: string[] = []
  effects.runs('report', async entries => new Map(entries.map(entry => {
    const outcome: Outcome = h.sessions.isChanging() ? 'wait' : 'done'
    if (outcome === 'done') sent.push(h.sessions.current().id)
    return [entry.key, outcome]
  })))
  h.onChanged(() => { void effects.wake() })
  effects.queue('report', 'task:run', {})
  const switched = deferred<void>(), commit = deferred<void>()
  const pending = h.sessions.withSelection(async ({ switchAgent, select }) => {
    // A resumed topic may use the very same runtime session but still create a different segment.
    const result = await switchAgent('old', '/work', { exactly: true })
    switched.resolve(); await commit.promise
    const next = h.db.create({ sessionId: result.sessionId, cwd: result.cwd, parentId: previous.id })
    select(next)
    return next
  })
  await switched.promise
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.sessions.current(), previous)
  assert.equal(h.sessions.isChanging(), true, 'runtime and selected segment must agree before admitting prompts/reports')
  assert.deepEqual(sent, []); assert.equal(effects.list().length, 1)
  await assert.rejects(async () => h.sessions.clearContext(assert.fail), /./, 'a second transition cannot bypass the outstanding history commit')
  commit.resolve(); const next = await pending
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.sessions.isChanging(), false)
  assert.deepEqual(sent, [next.id]); assert.equal(effects.list().length, 0)
})

test('a rejected directory fork wakes waiting effects on the unchanged conversation', async t => {
  const gate = deferred<Awaited<ReturnType<Runtime['fork']>>>(), h = harness(t, { fork: () => gate.promise }, true)
  const app = openAppDb({ file: ':memory:' }), effects = createEffects({ db: app.db })
  t.after(() => app.close())
  const sent: string[] = []
  effects.runs('report', async entries => new Map(entries.map(entry => {
    const outcome: Outcome = h.sessions.isChanging() ? 'wait' : 'done'
    if (outcome === 'done') sent.push(h.sessions.current().id)
    return [entry.key, outcome]
  })))
  h.onChanged(() => { void effects.wake() })
  const previous = h.sessions.current(), pending = h.sessions.switchDirectory('/other')
  effects.queue('report', 'task:run', {}); await effects.wake()
  gate.resolve({ ok: false, reason: 'missing' }); await assert.rejects(pending)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [previous.id]); assert.equal(effects.list().length, 0)
})

test('real history and rewind handlers hold selection admission through their database commits', async t => {
  const h = harness(t, {}, true)
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const ipc = checkedIpc({ handle: (channel, listener) => { handlers.set(channel, listener) }, on: () => {} })
  const deps = {
    db: h.db, current: h.sessions.current, setCurrent: h.sessions.select,
    agentInfo: h.view, isBusy: () => false, selectSession: h.sessions.withSelection,
  }
  registerHistoryIpc(ipc, { ...deps, dshHome: '/unused-test-home', chooseExportPath: async () => null })
  registerRewindIpc(ipc, deps)
  const seen: string[] = []
  h.onChanged(() => { if (!h.sessions.isChanging()) seen.push(h.sessions.current().id) })
  const original = h.sessions.current()
  assert.equal(handlers.has('history:resume-topic'), false)
  const resumed = original
  h.sessions.select(h.db.save(resumed, [{ role: 'user', text: 'rewind these words', receipt: null }]))
  seen.length = 0
  await handlers.get('timeline:rewind')?.({}, { words: 'rewind these words', occurrence: 0, keep: 0, text: 'revised words' })
  assert.notEqual(h.sessions.current().id, resumed.id)
  assert.equal(h.sessions.current().sessionId, 'forked')
  assert.deepEqual(seen, [h.sessions.current().id])
  assert.equal(h.sessions.isChanging(), false)
})

test('a selection callback retired by readiness cannot commit, even on the same runtime instance', async t => {
  for (const replacement of [false, true]) {
  const h = harness(t, {}, true), switched = deferred<void>(), commit = deferred<void>()
  const pending = h.sessions.withSelection(async ({ switchAgent, select }) => {
    const result = await switchAgent('older', '/other', { exactly: true })
    switched.resolve(); await commit.promise
    select(h.db.create({ sessionId: result.sessionId, cwd: result.cwd }))
  })
  await switched.promise
  if (replacement) h.live({ ...h.runtime })
  h.reconcile(started('replacement'), '/work')
  const current = h.sessions.current()
  commit.resolve(); await assert.rejects(pending)
  assert.equal(h.sessions.current(), current)
  assert.equal(h.sessions.current().sessionId, 'replacement')
  assert.equal(h.view().sessionId, 'replacement')
  assert.equal(h.sessions.isChanging(), false)
  }
})

test('context clear keeps the selected conversation available on preparation and storage failures', async t => {
  const { sessions, db } = harness(t, {}, true)
  const original = sessions.current()
  for (const reason of ['create', 'model']) {
    await assert.rejects(sessions.clearContext(async () => { throw Error(reason) }), new RegExp(reason))
    assert.equal(sessions.current(), original)
    assert.equal(sessions.isChanging(), false)
  }
  const save = db.rememberMain
  db.rememberMain = () => { throw Error('disk full') }
  await assert.rejects(sessions.clearContext(async (_, commit) => { commit('candidate'); return started() }), /disk full/)
  assert.equal(sessions.current(), original)
  assert.equal(sessions.isChanging(), false)
  db.rememberMain = save
  const next = await sessions.clearContext(async (_, commit) => { commit('new'); return started() })
  db.save(original, [{ role: 'user', text: 'late receipt' }])
  sessions.open('/work')
  assert.equal(sessions.current().id, next.conversationId)
  assert.equal(sessions.current().sessionId, 'new')
  assert.deepEqual(db.get(next.conversationId)!.messages, [])
})
