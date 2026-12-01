import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openAppDb } from '../src/backend/app-db.ts'
import { createEventCore } from '../src/backend/event-core.ts'
import { createRequestStore } from '../src/backend/request-store.ts'
import { createRequestRuntime, type RequestTasks } from '../src/backend/request-runtime.ts'
import { createDshBridge } from '../src/backend/dsh-bridge.ts'
import { HOST_RPC_INTERNAL_ERROR, HostRpcError } from '../src/shared/dsh-host-protocol.ts'
import { createFakeHostChild, createInMemoryHostIpc } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'

const reply = { goals: [{ goal: '解释', disposition: 'answer' }], actions: [{ kind: 'reply', scope: '解释' }] }
const where = { sessionId: 's1', conversationId: 'c1', cwd: '/work' }

function tasksDoing(log: string[]): RequestTasks {
  return {
    start: async ({ title, brief }, place) => { log.push(`start:${title}|${brief}:${place.conversationId}`); return { taskId: 't-new' } },
    message: async (taskId, text, place) => { log.push(`message:${taskId}:${text}:${place.cwd}`); return {} },
    stop: async (taskId) => { log.push(`stop:${taskId}`); throw new Error('任务不存在') },
  }
}

test('a request is decided once, by its own session, through the protocol; task actions run after with a receipt each', async () => {
  const log: string[] = []
  const requests = testRequests({ tasks: tasksDoing(log) })
  const id = requests.receive({ ...where, kind: 'prompt' })
  assert.match(id, /^r-[0-9a-f-]{36}$/)
  assert.deepEqual(await requests.decide({ requestId: id, sessionId: 'other', plan: reply }), { accepted: false, reason: `没有待处理的请求 ${id}；只能处理系统给出的【请求 ID】` })
  assert.equal((await requests.decide({ requestId: id, sessionId: 's1', plan: { goals: [] } })).accepted, false)
  const plan = { goals: [{ goal: '简报', disposition: 'delegate' }, { goal: '补充', disposition: 'update_task' }, { goal: '停下', disposition: 'stop_task' }],
    actions: [{ kind: 'start', brief: '做今日简报' }, { kind: 'message', taskId: 't1', text: '加科技新闻' }, { kind: 'stop', taskId: 't2' }] }
  assert.deepEqual(await requests.decide({ requestId: id, sessionId: 's1', plan }), { accepted: true, receipts: [
    { kind: 'start', ok: true, taskId: 't-new' }, { kind: 'message', ok: true, taskId: 't1' }, { kind: 'stop', ok: false, error: '任务不存在' },
  ] })
  assert.deepEqual(log, ['start:简报|做今日简报:c1', 'message:t1:加科技新闻:/work', 'stop:t2'], 'in order, in the request\'s conversation and folder; a start without a title is named by its goal')
  const titled = requests.receive({ ...where, kind: 'prompt' })
  await requests.decide({ requestId: titled, sessionId: 's1', plan: { goals: [{ goal: '整理今天的国际大事', disposition: 'delegate' }, { goal: '天气', disposition: 'delegate' }],
    actions: [{ kind: 'start', title: '国际大事', brief: '检索国际新闻' }, { kind: 'start', brief: '查深圳天气' }] } })
  assert.deepEqual(log.slice(3), ['start:国际大事|检索国际新闻:c1', 'start:天气|查深圳天气:c1'], 'its own title when it has one; else the goal it serves, in order')
  assert.deepEqual(requests.store.actions(id).map(action => [action.kind, action.status, action.taskId]), [['start', 'done', 't-new'], ['message', 'done', 't1'], ['stop', 'failed', null]])
  assert.match(String((await requests.decide({ requestId: id, sessionId: 's1', plan: reply }) as { reason: string }).reason), /已经提交过/)
})

test('endTurn settles only the ending turn\'s undecided requests while preserving requests already registered for a newer turn, and refuses report-turn routing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requests-turn-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const app = openAppDb({ file: path.join(dir, 'app.db') })
  t.after(() => app.close())
  const core = createEventCore({ app, publish: () => {} })
  const store = createRequestStore({ db: app.db })
  let currentTurn: { id: string, by: '' | 'user' | 'task', stopping?: boolean } | null = { id: 'turn-1', by: 'user' }
  const delegatedTurns: string[] = []
  const requests = createRequestRuntime({
    store,
    apply: core.apply,
    tasks: tasksDoing([]),
    activeTurn: (sid) => (sid === 's1' ? currentTurn : null),
    onDelegated: ({ turnId }) => { if (turnId) delegatedTurns.push(turnId) },
  })

  const decided = requests.receive({ ...where, turnId: 'turn-1', kind: 'prompt' })
  await requests.decide({ requestId: decided, sessionId: 's1', plan: { goals: [{ goal: '简报', disposition: 'delegate' }], actions: [{ kind: 'start', brief: '做简报' }] } })
  assert.deepEqual(delegatedTurns, ['turn-1'])

  const leftInTurn1 = requests.receive({ ...where, turnId: 'turn-1', kind: 'interjection' })
  const queuedForTurn2 = requests.receive({ ...where, turnId: 'turn-2', kind: 'prompt' })
  const elsewhere = requests.receive({ ...where, sessionId: 's2', turnId: 'turn-x', kind: 'prompt' })

  assert.deepEqual(requests.endTurn({ sessionId: 's1', turnId: 'turn-1', reason: 'unrouted' }), [leftInTurn1])
  assert.deepEqual([store.get(decided)?.status, store.get(leftInTurn1)?.status, store.get(leftInTurn1)?.failure], ['decided', 'failed', 'unrouted'])
  assert.equal(store.get(queuedForTurn2)?.status, 'received', 'a request registered for turn-2 is untouched by turn-1 ending')
  assert.equal(store.get(elsewhere)?.status, 'received', 'another session\'s turn is its own')

  // During a report turn (`by: 'task'`), commit_route is refused at the host boundary as well:
  currentTurn = { id: 'turn-report', by: 'task' }
  const refusedReport = await requests.decide({ requestId: queuedForTurn2, sessionId: 's1', plan: reply })
  assert.equal(refusedReport.accepted, false)
  assert.match(refusedReport.accepted ? '' : refusedReport.reason, /汇报轮/)

  // Once turn-2 starts as a user turn, queuedForTurn2 can be decided cleanly; a stale turn-3 request cannot:
  const futureTurn3 = requests.receive({ ...where, turnId: 'turn-3', kind: 'prompt' })
  currentTurn = { id: 'turn-2', by: 'user' }
  assert.equal((await requests.decide({ requestId: futureTurn3, sessionId: 's1', plan: reply })).accepted, false)
  assert.equal((await requests.decide({ requestId: queuedForTurn2, sessionId: 's1', plan: reply })).accepted, true)
  assert.equal(requests.fail({ requestId: elsewhere, sessionId: 's1', reason: 'undelivered' }), false)
  assert.equal(requests.fail({ requestId: elsewhere, sessionId: 's2', reason: 'undelivered' }), true)
})

test('a turn that ends while its decision is carried out stops what was not sent yet; each such action fails with why', async () => {
  const log: string[] = []
  let release!: () => void
  const requests = testRequests({ tasks: { ...tasksDoing(log), start: ({ brief }) => new Promise(resolve => { log.push(`start:${brief}`); release = () => resolve({ taskId: 't-new' }) }) } })
  const id = requests.receive({ ...where, turnId: 'turn-1', kind: 'prompt' })
  const plan = { goals: [{ goal: '简报', disposition: 'delegate' }, { goal: '补充', disposition: 'update_task' }],
    actions: [{ kind: 'start', brief: '做今日简报' }, { kind: 'message', taskId: 't1', text: '加科技新闻' }] }
  const decided = requests.decide({ requestId: id, sessionId: 's1', plan })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests.endTurn({ sessionId: 's2', reason: 'cancelled' }), [], 'another session\'s turn stops nothing here')
  requests.endTurn({ sessionId: 's1', turnId: 'turn-1', reason: 'cancelled' })
  release()
  const result = await decided
  assert.ok(result.accepted)
  assert.deepEqual(result.receipts.map(receipt => [receipt.kind, receipt.ok]), [['start', true], ['message', false]], 'the start already under way finishes')
  assert.deepEqual(log, ['start:做今日简报'], 'the message is never sent')
  assert.match(String((result.receipts[1] as { error: string }).error), /本轮已结束/)
  assert.deepEqual(requests.store.actions(id).map(action => action.status), ['done', 'failed'])
  const next = requests.receive({ ...where, turnId: 'turn-2', kind: 'prompt' })
  const again = requests.decide({ requestId: next, sessionId: 's1', plan })
  await new Promise(resolve => setImmediate(resolve))
  release()
  const later = await again
  assert.deepEqual(later.accepted ? later.receipts.map(receipt => receipt.ok) : later.reason, [true, true])
  assert.deepEqual(log.slice(1), ['start:做今日简报', 'message:t1:加科技新闻:/work'], 'a later turn\'s decision is carried out in full')
})

test('in the app database each change has its event, ids and kinds only; a relaunch fails the undecided and never redoes an action', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requests-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'app.db')
  const open = (tasks: RequestTasks) => {
    const app = openAppDb({ file })
    const core = createEventCore({ app, publish: () => {} })
    return { app, core, requests: createRequestRuntime({ store: createRequestStore({ db: app.db }), apply: core.apply, tasks }) }
  }
  let release!: () => void
  const first = open({ ...tasksDoing([]), start: () => new Promise(resolve => { release = () => resolve({ taskId: 't-late' }) }) })
  const asked = first.requests.receive({ ...where, kind: 'prompt' })
  const left = first.requests.receive({ ...where, kind: 'interjection' })
  void first.requests.decide({ requestId: asked, sessionId: 's1', plan: { goals: [{ goal: '机密的简报内容', disposition: 'delegate' }], actions: [{ kind: 'start', brief: '机密的简报内容' }] } })
  await new Promise(resolve => setImmediate(resolve))
  const events = first.core.since(0)
  assert.deepEqual(events.map(event => event.kind), ['request.received', 'request.received', 'request.decided'])
  assert.doesNotMatch(JSON.stringify(events), /机密/)
  first.app.close()
  release()

  const log: string[] = []
  const second = open(tasksDoing(log))
  assert.deepEqual(second.requests.recover(), { failed: 1, uncertain: 1 })
  const store = createRequestStore({ db: second.app.db })
  assert.deepEqual([store.get(left)?.status, store.get(left)?.failure], ['failed', 'interrupted'])
  assert.deepEqual(store.actions(asked).map(action => action.status), ['uncertain'])
  assert.deepEqual(log, [], 'an action whose receipt was lost is not sent again')
  assert.deepEqual(second.requests.recover(), { failed: 0, uncertain: 0 })
  second.app.close()
})

test('dsh-bridge binds main sessions over single-channel RPC, refuses prompts when bind fails, and answers routing.decide', async t => {
  const requests = testRequests()
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  let bindFails = false
  let promptedCount = 0
  const boundSessions: string[] = []
  const bridgeEvents: Array<Record<string, unknown>> = []
  hostPeer.onRequest('host.initialize', async () => ({ imagePromptEnabled: false, canResume: true }))
  hostPeer.onRequest('session.create', async () => ({
    sessionId: 's1',
    configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'm', options: [] }],
  }))
  hostPeer.onRequest('routing.foreground', async () => ({}))
  hostPeer.onRequest('routing.bind', async raw => {
    if (bindFails) throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'viva-routing is not ready')
    boundSessions.push((raw as { sessionId: string }).sessionId)
    return {}
  })
  hostPeer.onRequest('session.prompt', async () => {
    promptedCount += 1
    return { stopReason: 'end_turn', finalReply: false }
  })

  let child: ReturnType<typeof createFakeHostChild> | undefined
  const bridge = createDshBridge({
    routing: requests,
    dshBin: '/fake/dsh',
    profile: 'viva',
    overlay: '/fake/viva.patch.yml',
    cwd: '/work',
    ipcFactory,
    spawnFn: (() => {
      child = createFakeHostChild()
      return child
    }) as never,
    emit: ev => bridgeEvents.push(ev),
  })
  t.after(async () => {
    child?.exit(0)
    await bridge.dispose()
  })

  await bridge.start()
  await bridge.prompt('解释灰度发布')
  assert.deepEqual(boundSessions, ['s1'])
  assert.equal(promptedCount, 1)

  bindFails = true
  await bridge.prompt('再来一次')
  assert.equal(promptedCount, 1, 'when routing.bind fails, session.prompt is never called unnarrowed')
  assert.match(String(bridgeEvents.find(ev => ev.type === 'error')?.message ?? ''), /准备好|ready/)

  const id = requests.receive({ ...where, kind: 'prompt' })
  const decided = await hostPeer.request('routing.decide', { sessionId: 's1', requestId: id, plan: reply })
  assert.deepEqual(decided, { accepted: true, receipts: [{ kind: 'reply', ok: true }] })
})

test('request images persist on the request record without leaking into events and accompany start and message actions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-images-'))
  const app = openAppDb({ file: path.join(dir, 'app.db') })
  t.after(() => {
    app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const core = createEventCore({ app, publish: () => {} })
  const seen: Array<{ kind: string, images: unknown }> = []
  const store = createRequestStore({ db: app.db })
  const requests = createRequestRuntime({
    store,
    apply: core.apply,
    tasks: {
      start: async (_task, place) => { seen.push({ kind: 'start', images: place.images }); return { taskId: 't-img' } },
      message: async (_taskId, _text, place) => { seen.push({ kind: 'message', images: place.images }); return {} },
      stop: async () => ({}),
    },
  })
  const imageId = `${'a'.repeat(64)}.png`
  const id = requests.receive({ ...where, kind: 'prompt', images: [{ id: imageId }] })
  assert.deepEqual(store.get(id)?.images, [{ id: imageId }])
  assert.doesNotMatch(JSON.stringify(core.since(0)), new RegExp(imageId))
  const plan = {
    goals: [{ goal: '对照截图新建', disposition: 'delegate' }, { goal: '对照截图追问', disposition: 'update_task' }],
    actions: [{ kind: 'start', brief: '排查截图报错' }, { kind: 'message', taskId: 't-prev', text: '补充截图' }],
  }
  const decided = await requests.decide({ requestId: id, sessionId: 's1', plan })
  assert.equal(decided.accepted, true)
  assert.deepEqual(seen, [
    { kind: 'start', images: [{ id: imageId }] },
    { kind: 'message', images: [{ id: imageId }] },
  ])
})
