import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startHarness, eventually, DSH_TIMEOUT_MS } from './fixtures/dsh-harness.ts'
import { openHistoryDb } from '../src/backend/history-db.ts'
import { createTaskStore } from '../src/backend/task-store.ts'
import { createTaskRuntime, type TaskRuntime, type WindowSnapshot } from '../src/backend/task-runtime.ts'

import { DEEPSEEK_DEFAULT, piAiProviders, providerEnv, modelValue, type Provider } from '../src/backend/model-providers.ts'
import { startFakeLlm } from './fixtures/fake-llm.ts'

for (const mode of ['official', 'main', 'pinned', 'cross', 'disabled', 'unavailable', 'files'] as const) test('five DSH workers share the global summary model ' + mode, { timeout: DSH_TIMEOUT_MS }, async t => {
  let release!: () => void
  const gate = { promise: new Promise<void>(resolve => { release = resolve }), resolve: () => release() }
  const snapshots: WindowSnapshot[] = []
  const workers = new Map<string, string | undefined>()
  const summaries: Array<{ messages: unknown[], model?: string, thinking?: unknown, tools?: unknown[] }> = []
  const requests: string[] = []
  const replies: (string | null)[] = []
  const started = Date.now()
  const arrivals = new Map<string, number>()
  const custom = mode !== 'official'
  const decideFirst = (raw: object) => {
    const request = raw as { system?: unknown, messages: unknown[], model?: string, tools?: unknown[] }
    const input = JSON.stringify(request.messages)
    if (JSON.stringify(request.system ?? '').includes('后台任务进展')) {
      summaries.push(request)
      const seq = Number(input.match(/seq\\?":(\d+)/)?.[1])
      const quote = input.match(/sample-[0-4] cache policy/)?.[0]
      return { text: JSON.stringify({ summary: quote, refs: [{ seq, quote }] }) }
    }
    const sample = input.match(/WORKER_([0-4])/)?.[1]
    if (!sample) return { text: 'main context' }
    workers.set(sample, request.model)
    if (mode === 'files' && !input.includes('tool_result')) return { tool: { name: 'write', input: { file_path: 'output-' + sample + '.md', content: '# report ' + sample } } }
    if (!input.includes('tool_result')) return { tool: { name: 'read', input: { file_path: 'sample-' + sample + '.txt' } } }
    return { text: 'finished worker ' + sample, waitFor: gate.promise }
  }
  const gateway = custom ? await startFakeLlm({ decideFirst }) : null
  const p: Provider = {
    id: 'custom-probe', api: 'anthropic-messages', name: 'Gateway', key: 'sk-test-1234567890',
    baseURL: gateway?.url ?? '', models: ['worker', 'private-small', 'worker-b', 'worker-c', 'worker-d', 'worker-e'].map(id => ({ id })),
  }
  const h = await startHarness(t, custom ? {
    decideFirst, allow: mode === 'files',
    models: () => ({ providers: piAiProviders([p]),
      deepseek: true, defaultModel: { provider: p.id, model: 'worker' } }),
    env: providerEnv([p]),
  } : { decideFirst, models: () => ({ providers: {}, deepseek: true, defaultModel: DEEPSEEK_DEFAULT }) })
  if (gateway) h.defer(() => gateway.close())
  t.after(() => gate.resolve())
  for (let i = 0; i < 5; i++) writeFileSync(join(h.workspace, 'sample-' + i + '.txt'), 'sample-' + i + ' cache policy')
  let runtime: TaskRuntime | undefined
  const agent = h.bridge({ emit: event => {
    if (event.type === 'permission' && typeof event.requestId === 'string') void agent.respondPermission(event.requestId, 'allow-once')
    if (event.taskId) runtime?.dsh.receive(event)
  } })
  const info = await agent.start()
  t.diagnostic('Main ' + info.modelValue)
  const db = openHistoryDb({ file: ':memory:' })
  const sqlite = new DatabaseSync(':memory:')
  const store = createTaskStore({ db: sqlite })
  h.defer(() => { runtime?.dispose(); db.close(); sqlite.close() })
  let current = db.create({ sessionId: agent.currentSession(), cwd: h.workspace })
  const reports: string[] = []
  runtime = createTaskRuntime({ db, store, current: () => current, agentInfo: () => ({ mode: 'live' }), agent,
    effects: { queue: (_kind, key) => { reports.push(key) }, cancel: () => {}, cancelStarting: () => {} },
    summariesEnabled: () => mode !== 'files',
    summarizeProgress: async (request, signal) => {
      requests.push(request.sessionId)
      const selected = mode === 'disabled' ? 'off'
        : mode === 'unavailable' ? modelValue({ provider: p.id, model: 'removed' })
        : mode === 'cross' ? modelValue({ provider: 'deepseek-official', model: 'deepseek-flash' })
        : mode === 'pinned' ? modelValue({ provider: p.id, model: 'private-small' }) : 'main'
      const reply = await agent.taskProgress(request, signal, selected)
      replies.push(reply)
      return reply
    },
    publish: push => {
      if (push.type !== 'task_snapshot') return
      const snapshot = push.snapshot as WindowSnapshot
      snapshots.push(snapshot)
      if (snapshot.progress?.includes('cache policy')) arrivals.set(snapshot.taskId, Date.now() - started)
    },
  })
  const tasks = runtime.agent
  try {
    await agent.prompt('seed one')
    await agent.prompt('seed two')
    const ids = await Promise.all(Array.from({ length: 5 }, async (_, i) => (await tasks.start('WORKER_' + i)).taskId))
    assert.equal(new Set(ids).size, 5)
    if (mode === 'files') {
      assert.ok(await eventually(() => new Set(snapshots.filter(s => s.artifactCount === 1).map(s => s.taskId)).size === 5, { timeoutMs: 8000 }),
        JSON.stringify(snapshots.map(s => [s.status, s.currentAction, s.artifactCount]).slice(-15)))
      assert.equal(requests.length, 0)
      const recent = runtime.window.files(h.workspace, null)
      assert.equal(recent.rows.length, 5)
      for (const [i, id] of ids.entries()) {
        const row = recent.rows.find(item => item.taskId === id)
        assert.ok(row && 'path' in row)
        assert.equal(runtime.window.resolveFile(h.workspace, row, row.path, recent.epoch), 'output-' + i + '.md')
      }
    } else if (mode === 'disabled' || mode === 'unavailable') {
      assert.ok(await eventually(() => new Set(snapshots.filter(s => s.progress).map(s => s.taskId)).size === 5))
      assert.ok(await eventually(() => replies.length === 5))
      assert.deepEqual(replies, Array(5).fill(null))
      assert.equal(summaries.length, 0)
    } else {
      assert.ok(await eventually(() => arrivals.size === 5, { timeoutMs: 8000 }), JSON.stringify({ requests, summaries: summaries.length, snapshots: snapshots.map(s => [s.status, s.currentAction, s.progress]).slice(-25) }))
      assert.equal(summaries.length, 5)
      for (const [i, id] of ids.entries()) {
        assert.equal(snapshots.find(s => s.taskId === id && s.progress?.includes('cache policy'))?.progress, 'sample-' + i + ' cache policy')
      }
      for (const request of summaries) {
        const sample = JSON.stringify(request.messages).match(/sample-([0-4]) cache policy/)?.[1]
        assert.ok(sample && workers.has(sample))
        assert.equal(request.model, mode === 'pinned' ? 'private-small' : mode === 'main' ? 'worker' : 'deepseek-flash')
        if (!custom) assert.deepEqual(request.thinking, { type: 'disabled' })
        assert.ok(!request.tools?.length)
      }
    }
    if (custom) assert.equal(h.llm.requests.length, mode === 'cross' ? 5 : 0)
    assert.equal(await agent.compactContext(), true)
    await agent.clearContext(null, sessionId => { current = db.create({ sessionId, cwd: h.workspace }); db.rememberMain(current) })
    assert.equal(reports.length, 0)
    gate.resolve()
    assert.ok(await eventually(() => reports.length === 5))
    assert.equal(new Set(reports).size, 5)
    assert.equal(snapshots.filter(s => s.status === 'done' && !s.progress).length, 5)
    assert.ok(!JSON.stringify(store.list()).includes('cache policy'))
    t.diagnostic(JSON.stringify({ workers: [...workers.values()], requests: summaries.length, firstMs: [...arrivals.values()], elapsedMs: Date.now() - started }))
  } finally { gate.resolve() }
})
