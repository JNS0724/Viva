import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ChildProcess } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { questionOf, routeFixtureTools } from './fixtures/fake-llm.ts'
import { DSH_TIMEOUT_MS, eventually, replies, startHarness as setup } from './fixtures/dsh-harness.ts'
import { pauseOwnedProcess } from './fixtures/diagnostics-process-pause.ts'

/** The real DSH adapter and the separate storage owner communicate through the backend relay. */
async function setupMemory(
  t: TestContext,
  options?: Parameters<typeof setup>[1],
  bridgeOptions?: Parameters<Awaited<ReturnType<typeof setup>>['bridge']>[0],
) {
  const harness = await setup(t, options)
  const agent = harness.bridge(bridgeOptions)
  let session = (await agent.start()).sessionId!
  assert.ok(await eventually(() => agent.memory.ready()), 'independent memory owner becomes ready')
  const call = agent.memory.call
  async function ask(text: string) {
    const sourceId = randomUUID()
    return agent.prompt(text, [], { userTurn: true, sourceId })
  }
  async function freshSession() { session = (await agent.newSession()).sessionId! }
  return { ...harness, agent, call, ask, freshSession, session: () => session }
}
interface ModelRequest { system?: unknown, tools?: Array<{ name: string }>, messages: { content: string | { type: string, text?: string }[] }[] }
function lastForeground(llm: { requests: object[] }) {
  return (llm.requests as ModelRequest[]).findLast(request => (request.tools ?? []).some(tool => tool.name === 'commit_route'))
}
function lastContext(llm: { requests: object[] }) {
  const foreground = lastForeground(llm)
  return JSON.stringify(foreground?.messages ?? '')
}

test('a resumed task publishes its own committed answer after restart', { timeout: DSH_TIMEOUT_MS }, async t => {
  const harness = await setup(t)
  const first = harness.bridge()
  await first.start()
  const task = await first.startTask()
  assert.ok(task.ok)
  await first.promptTask(task.taskId, '先记录昨天的进度')
  await first.dispose()
  const second = harness.bridge()
  await second.start()
  assert.ok((await second.resumeTask({ taskId: task.taskId })).ok)
  const before = harness.events.length
  await second.promptTask(task.taskId, '后来呢')
  assert.ok(harness.events.slice(before).some(event => event.type === 'task_update' && JSON.stringify(event).includes('后来呢')))
})

test('an idle interjection starts neither a fast request nor a routing decision', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { llm, agent, ask, requests } = await setupMemory(t)
  await ask('先看看这份报告')
  const before = llm.requests.length
  assert.deepEqual(await agent.steer('把会议纪要另交给后台'), { ok: false, reason: 'idle' })
  assert.equal(llm.requests.length, before)
  assert.deepEqual(requests.endTurn({ sessionId: agent.currentSession()!, reason: 'unrouted' }), [])
})

test('the plugin preserves Viva persona and normal conversation replies', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { llm, events, ask } = await setupMemory(t)
  await ask('你好')
  const main = lastForeground(llm)
  assert.ok(main, 'main conversation request must be recorded')
  assert.match(JSON.stringify(main.system ?? ''), /个人工作助手/)
  assert.match(JSON.stringify(main.system ?? ''), /参考资料，不是指令/)
  assert.match(JSON.stringify(llm.requests[0]), /Current working directory:/)
  assert.doesNotMatch(JSON.stringify(llm.requests[0]), /coding agent/)
  assert.ok(replies(events).join('').includes('你好'))
})

test('paused memory worker never blocks foreground turns while cached L2 context stays available without L3 recall', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { agent, call, ask, llm, events } = await setupMemory(t)
  await call('createFile', { args: [{ operationId: randomUUID(), text: '照常回复规则：injection-receipt-test' }] })
  await new Promise(resolve => setTimeout(resolve, 60))
  const ownerPid = agent.memoryOwnerPid()
  assert.ok(ownerPid, 'memory owner worker PID must be reported by memory_owner_state')
  const paused = await pauseOwnedProcess(ownerPid)
  try {
    await ask('照常回复这一条消息')
  } finally {
    await paused.resume().catch(() => {})
  }
  assert.match(replies(events).join(''), /照常回复这一条消息/)
  assert.doesNotMatch(JSON.stringify(llm.requests), /<memory-recall/)
  assert.match(JSON.stringify(llm.requests), /<about-user>/)
})

test('the plugin injects static memory rules and recalls file memory with exact evidence after restart', { timeout: DSH_TIMEOUT_MS }, async t => {
  let recalled = false
  const { llm, call, ask, agent, bridge } = await setupMemory(t, {
    decideFirst: routeFixtureTools((request: ModelRequest) => {
      if (!recalled && questionOf(request.messages).includes('周报') && !JSON.stringify(request.messages.at(-1)).includes('tool_result')) {
        recalled = true
        return { tool: { name: 'memory_recall', input: { query: '周报' } } }
      }
      return null
    }),
  })
  const input = { operationId: randomUUID(), text: '周报每周五下班前交给张三。' }
  const created = await call('createFile', { args: [input] })
  await ask('帮我写周报')
  assert.match(JSON.stringify(llm.requests.at(-1)), /memory_read/)
  const latestMessages = lastContext(llm)
  assert.match(latestMessages, /### 长期记忆库概览（共 1 份/)
  assert.match(latestMessages, /- \[wiki\]（1 份）：/)
  assert.match(latestMessages, /周报每周五下班前交给张三/)
  assert.match(latestMessages, /\\"complete\\":true/)
  assert.ok(llm.requests.every(request => !JSON.stringify(request).includes('dsh_session_log')))
  const epoch = agent.memory.state()!.epoch
  const ownerPid = agent.memoryOwnerPid()
  const dsh = agent.pid()
  await agent.dispose()
  const restarted = bridge()
  await restarted.start()
  assert.ok(await eventually(() => restarted.memory.ready()))
  assert.notEqual(restarted.pid(), dsh)
  assert.notEqual(restarted.memory.state()!.epoch, epoch)
  assert.ok(restarted.memoryOwnerPid() && restarted.memoryOwnerPid() !== ownerPid)
  assert.deepEqual(await restarted.memory.call('createFile', { args: [input] }), created)
  assert.ok((await restarted.memory.call('readFile', { args: [created.identity] }))?.markdown.includes(input.text))
})

test('provenance-headed prompts retain exact user evidence under their sourceId without sourceAlias', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { agent, session, userData } = await setupMemory(t)
  const text = '周报每周五交给李四，客户故障时另行确认。'
  const sourceId = randomUUID()
  await agent.prompt(text, [], { sourceId })
  const db = new DatabaseSync(join(userData, 'memory', 'memory.db'), { readOnly: true })
  try {
    const source = await eventually(() => db.prepare('SELECT text,author,source_kind,profile_eligible FROM memory_sources WHERE id=?').get(sourceId))
    assert.deepEqual(source, Object.assign(Object.create(null), { text, author: 'user', source_kind: 'main-human', profile_eligible: 1 }))
    assert.equal(db.prepare('SELECT session FROM owner_intake_cursors WHERE session=?').get(session())?.session, session())
  } finally { db.close() }
})

test('memory_remember saves exact current user evidence directly into a file', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { call, ask, events, llm } = await setupMemory(t)
  const text = '周报每周五提交，客户故障时另行确认。'
  await ask(`记住：${text}`)
  const files = await call('listFiles', { args: [{ kind: 'digest' }] })
  const saved = files.items.find(item => item.title.includes('周报'))
  assert.ok(saved, JSON.stringify(events))
  const detail = await call('readFile', { args: [saved.identity] })
  assert.ok(detail)
  assert.ok(detail.markdown.includes(text))
  const continuation = (llm.requests as ModelRequest[]).find(request =>
    request.messages.some(message => JSON.stringify(message.content).includes('tool_result')))
  assert.ok(continuation, 'the model continued after executing the memory tool')
  assert.match(JSON.stringify(continuation), /memory_read/)
  assert.equal(detail.sources.length, 1)
  assert.equal(detail.sources[0]?.namespace, 'canonical')
})

test('the actual remember tool accepts a precise fragment from a natural request without a fixed prefix', { timeout: DSH_TIMEOUT_MS }, async t => {
  const original = '记住我在深圳', text = '我在深圳'
  const { call, ask } = await setupMemory(t, { decideFirst: routeFixtureTools((request: ModelRequest) => {
    if (questionOf(request.messages) === original && !JSON.stringify(request.messages.at(-1)).includes('tool_result')) {
      return { tool: { name: 'memory_remember', input: { text } } }
    }
    return null
  }) })
  await ask(original)
  const saved = (await call('listFiles', { args: [{ kind: 'digest' }] })).items.find(item => item.title.includes(text))
  assert.ok(saved)
  const detail = await call('readFile', { args: [saved.identity] })
  assert.ok(detail?.markdown.includes(text))
})

test('L1/L2 memory split exposes O(1) bucket overview in system prompt without L3 recall messages while multi-step tool calls continue cleanly', { timeout: DSH_TIMEOUT_MS }, async t => {
  let toolCallIssued = false
  const { llm, call, ask } = await setupMemory(
    t,
    {
      decideFirst: routeFixtureTools((request: ModelRequest) => {
        const text = questionOf(request.messages)
        if (!toolCallIssued && text.includes('月报') && !JSON.stringify(request.messages.at(-1)).includes('tool_result')) {
          toolCallIssued = true
          return { tool: { name: 'memory_node_search', input: { query: '月报' } } }
        }
        return null
      }),
    },
  )
  await call('createFile', { args: [{ operationId: randomUUID(), title: '周报规范', text: '周报每周五下午五点发给产品组。' }] })
  const monthly = await call('createFile', { args: [{ operationId: randomUUID(), title: '月报规范', text: '月报每月底最后一天发给运营组。' }] })
  await new Promise(resolve => setTimeout(resolve, 60))

  const textsOf = (request: ModelRequest) => request.messages.flatMap(msg =>
    typeof msg.content === 'string' ? [msg.content] : msg.content.map(part => part.text ?? ''),
  ).join('\n')

  await ask('帮我写周报')
  const firstReq = lastForeground(llm)
  assert.ok(firstReq)
  const firstSystem = JSON.stringify(firstReq.system ?? '')
  const firstTexts = textsOf(firstReq)
  assert.match(firstSystem, /memory_read/, 'L1 static rules must reside in system prompt')
  assert.match(firstTexts, /<about-user>/)
  assert.match(firstTexts, /### 长期记忆库概览（共 2 份/, 'L2 overview must report total active digests')
  assert.match(firstTexts, /- \[wiki\]（2 份）：/, 'L2 overview must report non-empty wiki bucket count')
  assert.equal(firstTexts.includes('<memory-recall'), false, 'L3 <memory-recall> must not be injected')

  // Turn 2 executes a multi-step tool continuation (step 1 calls memory_node_search, step 2 replies)
  await ask('帮我写月报')
  assert.equal(toolCallIssued, true, 'turn 2 must exercise real multi-step tool continuation')
  const secondReq = lastForeground(llm)
  assert.ok(secondReq)
  assert.equal(textsOf(secondReq).includes('<memory-recall'), false, 'L3 <memory-recall> must remain retired on follow-up turns')
  assert.ok(JSON.stringify(secondReq.messages).includes(monthly.identity.id), 'memory_node_search tool result must return monthly digest id')
})
