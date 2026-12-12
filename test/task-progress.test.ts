import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createTaskProgress, excerpt, validatedProgress } from '../src/backend/task-progress.ts'
import { progressPermit } from '../plugins/host/lib/task-progress.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import { progressTasks } from '../src/renderer/tasks-state.ts'

const answer = (seq: number, quote: string, summary = quote) => JSON.stringify({ summary, refs: [{ seq, quote }] })
const content = (text: string) => [{ content: { type: 'text', text } }]

test('restrict summary evidence to latest exact quotes and reject unrelated outcomes and invented counts', () => {
  for (const text of ['调整缓存过期策略', '检测到数据库连接超时', '备用方案使用本地索引', '通知已排队']) {
    const events = [{ seq: 2, tool: 'read', text }]
    assert.equal(validatedProgress(answer(2, text), events), text)
    for (const raw of [null, 'null', 'invalid', answer(1, text), answer(2, text + 'xx'), answer(2, text, text + '，回归通过'),
      answer(2, text, text + '，已送达'), answer(2, text, text + ' 22'), answer(2, text, '全部代码已合并')]) {
      assert.equal(validatedProgress(raw, events), null)
    }
  }
  assert.equal(excerpt(content('password: secret')), '')
  assert.equal(excerpt(content('/Users/name/private/file hello')), '[path] hello')
  assert.equal(excerpt(content('x '.repeat(25000) + '\nlast line')), 'last line')
})

test('permit requires an observed worker identity and expires on a route change', () => {
  const route = { provider: 'custom-local', model: 'deepseek-flash' }
  const missing = progressPermit(route)!
  missing.observe(undefined)
  missing.observe(route)
  assert.equal(missing.allowed(route), false)
  const p = progressPermit(route)!
  assert.equal(p.allowed(route), false)
  p.observe(route)
  assert.ok(p.allowed(route))
  p.observe({ ...route, provider: 'deepseek-official' })
  assert.equal(p.allowed(route), false)
})

test('coalesce reads, ignore stale and duplicate evidence, keep useful progress, abort on removal', async () => {
  const calls: number[] = []
  const signals: AbortSignal[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const p = createTaskProgress(async ({ events }, signal) => {
    const { seq, text } = events.at(-1)!
    calls.push(seq)
    signals.push(signal)
    if (seq === 4) await gate
    if (seq === 8) return null
    return answer(seq, text)
  }, () => {}, { coalesce: 1, interval: 2 })
  function read(seq: number, text: string) {
    const toolCallId = String(seq)
    p.accept('task', 'run', seq - 1, { sessionUpdate: 'tool_call', title: 'read', toolCallId, rawInput: { file_path: text } })
    p.accept('task', 'run', seq, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', progressTurn: 'turn', content: content(text) })
  }
  read(2, 'cache policy')
  read(4, 'old policy')
  await delay(15)
  read(6, 'new policy')
  assert.deepEqual(calls, [4])
  release()
  await delay(30)
  assert.equal(p.text('task', 'run'), 'new policy')
  read(8, 'more facts')
  await delay(15)
  read(10, 'more facts')
  await delay(15)
  assert.deepEqual(calls, [4, 6, 8])
  assert.equal(p.text('task', 'run'), 'new policy')
  assert.equal(p.text('task', 'another'), undefined)
  p.accept('task', 'run', 11, { sessionUpdate: 'config_option_update' })
  assert.equal(p.text('task', 'run'), undefined)
  read(4, 'next policy')
  await Promise.resolve()
  p.drop('task')
  await delay(10)
  assert.equal(signals.length, 3)
})

test('five visible progress rows prioritize waits, reject older revisions and clear settled progress', () => {
  let state: State = initialState
  function push(taskId: string, revision: number, status: 'running' | 'waiting' | 'done') {
    state = reduce(state, { type: 'task_snapshot', snapshot: {
      taskId, runId: taskId, title: taskId, status, currentAction: null, waitingFor: null,
      startedAt: 1, updatedAt: 2, endedAt: status === 'done' ? 2 : null, resultPreview: '', revision, taskSeq: 0,
      progress: 'cache policy', opening: revision === 1 ? { words: 'read', task: { id: taskId, title: taskId, words: 'read', segmentId: 's'+taskId } } : undefined,
    } })
  }
  for (let i = 0; i < 5; i++) push(String(i), 1, 'running')
  assert.equal(progressTasks(state).length, 5)
  push('2', 3, 'waiting')
  push('2', 2, 'running')
  assert.equal(progressTasks(state)[0].status, 'waiting')
  push('2', 4, 'done')
  assert.equal(state.tasks.list.find(task => task.id === '2')?.progress, undefined)
  assert.equal(progressTasks(state).length, 4)
  for (const id of ['0','1','3','4']) push(id, 4, 'done')
  assert.deepEqual(progressTasks(state), [])
})

test('complete source lines preserve negation and cannot be shortened or reversed', () => {
  for (const [text, falseClaim] of [
    ['通知已排队，尚未发出', '通知已发出'],
    ['支付结果未确认，请勿重复提交', '支付结果已确认'],
    ['the migration is not ready', 'the migration is ready'],
    ['尚未确认通知已发出', '通知已发出'],
  ]) {
    const events = [{ seq: 4, tool: 'read', text }]
    assert.equal(validatedProgress(answer(4, text, falseClaim), events), null)
    assert.equal(validatedProgress(answer(4, falseClaim), events), null)
    assert.equal(validatedProgress(answer(4, text), events), text)
  }
})

test('reset cancels pending and in-flight work, retains local reads, and excludes disabled evidence', async () => {
  let enabled = true
  const sent: string[][] = []
  let active!: AbortSignal
  const p = createTaskProgress(async ({ events }, signal) => {
    sent.push(events.map(e => e.text))
    active = signal
    if (sent.length === 1) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    const last = events.at(-1)!
    return answer(last.seq, last.text)
  }, () => {}, { coalesce: 1, interval: 1, enabled: () => enabled })
  function read(seq: number, text: string) {
    const toolCallId = String(seq)
    p.accept('task', 'run', seq - 1, { sessionUpdate: 'tool_call', title: 'read', toolCallId, rawInput: { file_path: text } })
    p.accept('task', 'run', seq, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', progressTurn: 'turn', content: content(text) })
  }
  read(2, 'pending data')
  p.reset()
  read(4, 'first request')
  await delay(20)
  enabled = false
  p.reset()
  assert.equal(active.aborted, true)
  read(6, 'disabled data')
  assert.match(p.text('task', 'run')!, /3/)
  await delay(20)
  enabled = true
  p.reset()
  read(8, 'fresh request')
  await delay(20)
  assert.deepEqual(sent, [['first request'], ['fresh request']])
  assert.equal(p.text('task', 'run'), 'fresh request')
  p.reset()
  assert.match(p.text('task', 'run')!, /4/)
})
