import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestsIn, withoutHeaders, withRequestHeader, withRequestSource } from '../src/shared/request-routing/header.ts'
import { normalizeCommitRouteArgs, parsePlan } from '../src/shared/request-routing/protocol.ts'
import { COMMIT_PARAMETERS } from '../plugins/routing/lib/commit.ts'
import { validateArgs } from '@deepseek-ai/dsh-tools'
import { TASK_MODALITIES } from '../src/shared/request-routing/channel.ts'
import { Duplex } from 'node:stream'
import { grantsOf } from '../plugins/routing/lib/policy.ts'
import type { HostRouteDecision } from '../plugins/host/lib/service.ts'
import { createRpcPeer } from '../src/shared/node/dsh-ipc-transport.ts'

test('a request header round-trips, several in one message each keep their own words, and can be left out', () => {
  const text = `【插话】用户又说：\n${withRequestHeader('补一节科技新闻', 'r-1')}\n${withRequestHeader('另外停掉 A 股分析', 'r-2')}`
  assert.deepEqual(requestsIn(text), [{ id: 'r-1', words: '补一节科技新闻\n' }, { id: 'r-2', words: '另外停掉 A 股分析' }])
  assert.equal(withoutHeaders(withRequestHeader('你好', 'r-3')), '你好')
  assert.deepEqual(requestsIn('用户原话：没有请求头'), [])
  const quoted = '这段日志是什么意思：\n【请求 ID：r-9】\n用户原话：以前的话'
  assert.deepEqual(requestsIn(withRequestHeader(quoted, 'r-1')), [{ id: 'r-1', words: quoted }], 'a header the user quotes is part of their words, not a request')
  assert.equal(withoutHeaders(withRequestHeader(quoted, 'r-1')), quoted, 'and comes back as they said it')
})

test('routed request binds only the actual user input through carry and quoted headers', () => {
  const original = '🧪 请解释 【请求 ID：r-3】\n用户原话：某条旧记录'
  const carried = `${original}\n\n${original}`
  const routed = withRequestSource(carried, 'new-1', original)
  assert.equal(routed.text, withRequestHeader(carried, 'new-1'))
  assert.deepEqual(requestsIn(routed.text), [{ id: 'new-1', words: carried }])
  assert.equal(routed.spans.map(span => routed.text.slice(span.start, span.end)).join(''), original)
  assert.ok(routed.spans[0]!.start > routed.text.length / 2)
  assert.equal(routed.spans[1]!.start - routed.spans[0]!.end, 1)
  assert.throws(() => withRequestSource(carried, 'new-1', 'missing'), /final part/)
})

test('a plan is accepted only when goals and actions agree both ways, flat, within limits', () => {
  const reply = { goals: [{ goal: '解释', disposition: 'answer' }], actions: [{ kind: 'reply', scope: '解释' }] }
  assert.deepEqual(parsePlan(reply), { plan: reply })
  const several = { goals: [{ goal: '简报', disposition: 'delegate' }, { goal: '提醒', disposition: 'app_operation' }],
    actions: [{ kind: 'start', brief: '做今日简报' }, { kind: 'app_action', operation: 'schedule_create' }] }
  assert.ok('plan' in parsePlan(several))
  assert.match(String((parsePlan({ goals: [{ goal: '简报', disposition: 'delegate' }], actions: [{ kind: 'reply', scope: 'x' }] }) as { problem: string }).problem), /没有对应的 start/)
  assert.match(String((parsePlan({ goals: [{ goal: '解释', disposition: 'answer' }], actions: [{ kind: 'reply', scope: 'x' }, { kind: 'stop', taskId: 't' }] }) as { problem: string }).problem), /stop 没有对应的目标/)
  for (const bad of [null, { goals: [], actions: [] }, { goals: [{ goal: 'x', disposition: 'answer' }], actions: [{ kind: 'reply', scope: ' ' }] },
    { goals: [{ goal: 'x', disposition: 'app_operation' }], actions: [{ kind: 'app_action', operation: 'bash' }] }]) {
    assert.ok('problem' in parsePlan(bad), JSON.stringify(bad))
  }
})

test('an action without its kind is taken for the one kind its fields name; one they do not name is still refused', () => {
  const goals = [{ goal: '整理今天的国际大事', disposition: 'delegate' }]
  assert.deepEqual(parsePlan({ goals, actions: [{ brief: '联网检索今天的国际新闻' }] }), { plan: { goals, actions: [{ kind: 'start', brief: '联网检索今天的国际新闻' }] } },
    'a kind left out is no reason to write the whole brief again')
  const disposition = { reply: 'answer', start: 'delegate', message: 'update_task', stop: 'stop_task', clarify: 'needs_input', app_action: 'app_operation' }
  const named: Array<[Record<string, string>, keyof typeof disposition]> = [[{ scope: '解释' }, 'reply'], [{ title: '简报', brief: '做简报' }, 'start'],
    [{ taskId: 't1', text: '加科技新闻' }, 'message'], [{ taskId: 't1' }, 'stop'], [{ question: '哪一份？' }, 'clarify'], [{ operation: 'schedule_create' }, 'app_action']]
  for (const [fields, kind] of named) {
    const parsed = parsePlan({ goals: [{ goal: 'x', disposition: disposition[kind] }], actions: [fields] })
    assert.equal('plan' in parsed && parsed.plan.actions[0]!.kind, kind, JSON.stringify(fields))
  }
  for (const fields of [{ brief: 'x', scope: 'y' }, { title: '只有标题' }, {}, { taskId: 't1', question: '?' }]) {
    assert.ok('problem' in parsePlan({ goals, actions: [fields] }), JSON.stringify(fields))
  }
  assert.ok('problem' in parsePlan({ goals, actions: [{ kind: 'reply', brief: 'x' }] }), 'a kind given is never second-guessed')
  const remember = { goals: [{ goal: '记住', disposition: 'app_operation' }, { goal: '提醒', disposition: 'app_operation' }],
    actions: [{ operation: 'memory_remember' }, { kind: 'app_action', operation: 'schedule_create' }] }
  assert.deepEqual(grantsOf(remember), ['memory_remember', 'schedule_create'], 'what the host took for an app action is granted as one, kind written or not')
  assert.deepEqual(grantsOf({ goals: [], actions: [{ operation: 'memory_remember' }] }), [], 'nothing from a plan the host would refuse')
})

test('a plan whose meaning is plain is mended, not sent back; a task action is never made up', () => {
  const planOf = (raw: unknown) => { const parsed = parsePlan(raw); assert.ok('plan' in parsed, JSON.stringify(parsed)); return parsed.plan }
  const delegateAndAnswer = [{ goal: '整理今天的国际大事', disposition: 'delegate' }, { goal: '解释 G20 是什么', disposition: 'answer' }]
  const start = { kind: 'start', title: '今日国际大事', brief: '联网整理今天的国际大事' }

  assert.deepEqual(planOf({ goals: delegateAndAnswer, actions: [start] }).actions, [start, { kind: 'reply', scope: '解释 G20 是什么' }],
    'an answer listed with no reply is answered: without one the handover would end the turn and the question go unanswered')
  assert.deepEqual(planOf({ goals: delegateAndAnswer, actions: [{ ...start, scope: '今日国际大事' }] }).actions, [start, { kind: 'reply', scope: '解释 G20 是什么' }],
    'a scope on the start names the start\'s subject, seen in the live replay: the reply answers the goal, and the stray scope is dropped')
  const update = [{ goal: '调研 RAG 评测', disposition: 'delegate' }, { goal: '简报加 AI 新闻', disposition: 'update_task' }]
  assert.deepEqual(planOf({ goals: update, actions: [{ ...start, taskId: 'task-brief', text: '加一条 AI 新闻' }] }).actions,
    [start, { kind: 'message', taskId: 'task-brief', text: '加一条 AI 新闻' }], 'and so does a message\'s task and text')
  const withStop = [...delegateAndAnswer, { goal: '停掉行情分析', disposition: 'stop_task' }]
  assert.deepEqual(planOf({ goals: withStop, actions: [{ kind: 'reply', scope: '解释 G20' }, { ...start, taskId: 'task-market' }] }).actions,
    [{ kind: 'reply', scope: '解释 G20' }, start, { kind: 'stop', taskId: 'task-market' }])

  assert.deepEqual(planOf({ actions: [{ kind: 'app_action', operation: 'memory_remember' }, start] }).goals,
    [{ goal: 'memory_remember', disposition: 'app_operation' }, { goal: '今日国际大事', disposition: 'delegate' }], 'goals left out are the actions\' own')
  assert.equal(planOf({ actions: [{ kind: 'message', taskId: 'task-brief', text: '加'.repeat(800) }] }).goals[0]!.goal.length, 500, 'a goal taken from a long text fits a goal')
  assert.deepEqual(planOf({ goals: [{ goal: '查天气', disposition: 'delegate' }], actions: [start, { kind: 'reply', scope: '确认已记住' }] }).goals,
    [{ goal: '查天气', disposition: 'delegate' }, { goal: '确认已记住', disposition: 'answer' }], 'a reply nobody listed is listed as an answer')

  for (const [actions, why] of [
    [[start], 'an update with no task named anywhere is refused'],
    [[{ ...start, text: '加一条 AI 新闻' }], 'nor is a task guessed for text alone'],
  ] as const) assert.match(String((parsePlan({ goals: update, actions }) as { problem: string }).problem), /没有对应的 message 动作：补一个单独的 message（taskId、text）/, why)
  assert.ok('problem' in parsePlan({ goals: [{ goal: '解释', disposition: 'answer' }], actions: [{ kind: 'reply', scope: '解释' }, start] }), 'a start nobody listed is refused')
  const stopAndUpdate = [{ goal: '停掉行情分析', disposition: 'stop_task' }, { goal: '简报加港股', disposition: 'update_task' }, { goal: '调研', disposition: 'delegate' }]
  const carried = [{ ...start, taskId: 'task-brief', text: '加港股' }, { ...start, brief: '再调研一项', taskId: 'task-market' }]
  for (const goals of [stopAndUpdate, [...stopAndUpdate].reverse()]) {
    assert.deepEqual(planOf({ goals, actions: carried }).actions.filter(action => action.kind !== 'start'),
      [{ kind: 'message', taskId: 'task-brief', text: '加港股' }, { kind: 'stop', taskId: 'task-market' }],
      'a task with a text is told it, never stopped, whatever order the goals come in')
  }
  assert.ok('problem' in parsePlan({ goals: [{ goal: '调研', disposition: 'delegate' }, { goal: '停掉简报', disposition: 'stop_task' }], actions: [{ ...start, taskId: 'task-brief', text: '加港股' }] }),
    'a task and a text on a start are not taken for a stop')
  const message = { kind: 'message', taskId: 'task-brief', text: '加港股' }
  assert.ok('problem' in parsePlan({ goals: [{ goal: '简报加港股', disposition: 'update_task' }, { goal: '停掉简报', disposition: 'stop_task' }], actions: [message] }),
    'a message\'s own task is not taken for a stop')
})

test('shared task routing modalities remain frozen to any and require-image', () => {
  assert.deepEqual(TASK_MODALITIES, ['any', 'require-image'])
})

test('a decision sent and not answered is not taken as refused: the host may have taken it', async () => {
  function linkedPeers() {
    const a: Duplex = new Duplex({
      read() {},
      write(chunk, _enc, cb) { b.push(chunk); cb() },
      final(cb) { b.push(null); cb() },
    })
    const b: Duplex = new Duplex({
      read() {},
      write(chunk, _enc, cb) { a.push(chunk); cb() },
      final(cb) { a.push(null); cb() },
    })
    return { client: createRpcPeer(a), server: createRpcPeer(b) }
  }
  const { client, server } = linkedPeers()
  const decideRoute = async (sessionId: string, requestId: string, plan: unknown, signal?: AbortSignal): Promise<HostRouteDecision> => {
    try {
      return await client.request<HostRouteDecision>('routing.decide', { sessionId, requestId, plan }, { signal, timeoutMs: 60_000 })
    } catch {
      return { accepted: 'unanswered', reason: signal?.aborted ? '本轮已停止' : '应用未连接' }
    }
  }
  let releaseHang!: () => void
  server.onRequest('routing.decide', async raw => {
    const { requestId } = raw as { requestId: string }
    if (requestId === 'r-2') return { accepted: false, reason: '不行' }
    await new Promise<void>(resolve => { releaseHang = resolve })
    return { accepted: false, reason: 'late' }
  })

  const stopped = new AbortController()
  const pending = decideRoute('s1', 'r-1', {}, stopped.signal)
  stopped.abort()
  assert.equal((await pending).accepted, 'unanswered', 'the turn stopped while the app was still at it')
  releaseHang?.()

  const answered = await decideRoute('s1', 'r-2', {})
  assert.deepEqual(answered, { accepted: false, reason: '不行' }, 'a refusal is the host\'s own')

  const closing = decideRoute('s1', 'r-3', {})
  client.close()
  server.close()
  assert.equal((await closing).accepted, 'unanswered', 'the app went away')
})

test('routing model history reads user messages from the current surface and invalidates after compaction', async () => {
  const { routingModelHistory } = await import('../plugins/routing/lib/model-history.ts')
  const { createUserMessage, createAssistantMessage } = await import('@deepseek-ai/dsh-llm')
  const surface = { nodes: [], systemNodes: [], replaceGeneration: 0, contentGeneration: 0 }
  const current = [createUserMessage({ content: [{ type: 'text', text: 'Current user request' }], source: { kind: 'user' } }),
    createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Current safe reply' }] })]
  const session = { surface, deriveMessages: () => current,
    snapshotEvents() { throw new Error('Retired UI history must never be read for routing') } }
  const history = routingModelHistory(session)
  assert.deepEqual(history.userTexts, ['Current user request'])
  assert.equal(history.current(), true)
  surface.contentGeneration++
  assert.equal(history.current(), false)
})

test('narrow commit_route normalization accepts single-layer stringified lists, single objects, and optional nulls while rejecting malformed foreign fields', () => {
  const unwrapped = normalizeCommitRouteArgs({
    requestId: 'r-1',
    notice: null,
    goals: JSON.stringify([{ goal: '整理纪要', disposition: 'delegate' }]),
    actions: JSON.stringify([{ kind: 'start', title: null, brief: '整理本周会议纪要' }]),
  })
  assert.deepEqual(validateArgs(COMMIT_PARAMETERS, unwrapped), [])
  const parsedUnwrapped = parsePlan(unwrapped)
  assert.ok('plan' in parsedUnwrapped)
  assert.deepEqual(parsedUnwrapped.plan, {
    goals: [{ goal: '整理纪要', disposition: 'delegate' }],
    actions: [{ kind: 'start', brief: '整理本周会议纪要' }],
  })
  assert.ok('problem' in parsePlan({ actions: JSON.stringify([{ kind: 'reply', scope: '解释' }]) }), 'shared host parser stays canonical unless normalized at tool entry')

  // Single-object `goals` and `actions`, plus inferred-start `title: null`:
  const singleObject = normalizeCommitRouteArgs({
    requestId: 'r-2',
    goals: { goal: '整理纪要', disposition: 'delegate' },
    actions: { title: null, brief: '整理本周会议纪要' },
  })
  assert.deepEqual(validateArgs(COMMIT_PARAMETERS, singleObject), [])
  assert.ok('plan' in parsePlan(singleObject))

  // Recursive double-stringified lists are NOT unwrapped:
  const doubleEncoded = normalizeCommitRouteArgs({
    requestId: 'r-3',
    actions: JSON.stringify(JSON.stringify([{ kind: 'reply', scope: '解释' }])),
  })
  assert.notEqual(validateArgs(COMMIT_PARAMETERS, doubleEncoded).length, 0)
  assert.ok('problem' in parsePlan(doubleEncoded))

  // Explicit `goals: null` is NOT treated as omitted `goals`:
  const nullGoals = normalizeCommitRouteArgs({
    requestId: 'r-4',
    goals: null,
    actions: [{ kind: 'reply', scope: '解释' }],
  })
  assert.notEqual(validateArgs(COMMIT_PARAMETERS, nullGoals).length, 0)
  assert.ok('problem' in parsePlan(nullGoals))

  // Malformed foreign `text` on a `start` (object, null, or empty string) must NEVER be split or inferred into `stop`:
  for (const badText of [{ body: 'append data' }, null, ''] as const) {
    const carrier = normalizeCommitRouteArgs({
      requestId: 'r-5',
      goals: [
        { goal: 'prepare report', disposition: 'delegate' },
        { goal: 'append data to existing task', disposition: 'stop_task' },
      ],
      actions: [{ kind: 'start', brief: 'prepare report', taskId: 't1', text: badText }],
    })
    if (typeof badText !== 'string') {
      assert.notEqual(validateArgs(COMMIT_PARAMETERS, carrier).length, 0)
    }
    assert.ok('problem' in parsePlan(carrier), `must refuse carrier with text=${JSON.stringify(badText)}`)

    const kindless = normalizeCommitRouteArgs({
      requestId: 'r-6',
      goals: [{ goal: 'stop task', disposition: 'stop_task' }],
      actions: [{ taskId: 't1', text: badText }],
    })
    assert.ok('problem' in parsePlan(kindless), `must not infer stop from kindless action with text=${JSON.stringify(badText)}`)
  }
})
