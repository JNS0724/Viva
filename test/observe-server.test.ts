import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scratch } from './fixtures/scratch.js'
import { openTraceDb } from '../plugins/trace/lib/store.ts'
import { diagnosticAlias, newDiagnosticIdentity } from '../src/diagnostics/node/identity.ts'
import { createObserverStore, defaultVivaDataDir } from '../scripts/observe/data.ts'
import { startObserveServer } from '../scripts/observe/server.ts'

function httpRequest(port: number, reqPath: string, opts?: { method?: string, host?: string }): Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: opts?.method ?? 'GET',
      headers: opts?.host ? { Host: opts.host } : undefined,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

function seedFixtureDataDir(dir: string) {
  const sessionMain = 'sess-main-1111'
  const sessionTask = 'task-bg-2222'
  const convId = 'conv-main-0001'

  // 1. Seed v3 trace.db
  const traceFile = path.join(dir, 'trace.db')
  const trace = openTraceDb({ file: traceFile })
  const sharedSys = { role: 'system', content: '你是 Viva' }
  const msg1 = { role: 'user', content: '帮我查一下对账超时' }
  const msg2 = { role: 'assistant', content: '我先检索文档' }
  const msg3 = { role: 'tool', content: '命中 2 个文件' }
  trace.recordCall(
    { sessionId: sessionMain, turn: 1, step: 1, at: 1_700_000_001_000, status: 'completed', provider: 'deepseek', model: 'deepseek-v4', attempts: 1, inputTokens: 1200, outputTokens: 100, durationMs: 900 },
    { provider: 'deepseek', model: 'deepseek-v4', config: { temperature: 0 }, messages: [sharedSys, msg1], tools: [{ name: 'read' }] },
  )
  trace.recordCall(
    { sessionId: sessionMain, turn: 1, step: 2, at: 1_700_000_005_000, status: 'completed', provider: 'deepseek', model: 'deepseek-v4', attempts: 2, inputTokens: 2800, outputTokens: 250, durationMs: 12_500 },
    { provider: 'deepseek', model: 'deepseek-v4', config: { temperature: 0 }, messages: [sharedSys, msg1, msg2, msg3], tools: [{ name: 'read' }] },
  )
  trace.recordSteps(sessionMain, [
    { seq: 1, at: 1_700_000_002_000, kind: 'thought', text: '先检查对账相关代码' },
    { seq: 2, at: 1_700_000_003_000, kind: 'tool', callId: 'c1', name: 'read', args: { file_path: 'src/reconcile.ts' }, status: 'completed', result: { content: 'ok' } },
  ])
  trace.recordCall(
    { sessionId: sessionTask, turn: 1, step: 1, at: 1_700_000_008_000, status: 'failed', provider: 'deepseek', model: 'deepseek-v4', attempts: 1, inputTokens: null, outputTokens: null, durationMs: 3100 },
    { provider: 'deepseek', model: 'deepseek-v4', config: {}, messages: [{ role: 'user', content: '跑全量回归' }], tools: [] },
  )
  trace.recordSteps(sessionTask, [
    { seq: 1, at: 1_700_000_009_000, kind: 'tool', callId: 't1', name: 'bash', args: { command: 'npm test' }, status: 'failed', result: { error: { code: 'ABORTED', message: 'stopped' } } },
  ])
  trace.close()

  // 2. Seed app.db (conversations, messages, background_tasks, effects)
  const appDb = new DatabaseSync(path.join(dir, 'app.db'))
  appDb.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, session_id TEXT, cwd TEXT, model TEXT, updated_at INTEGER NOT NULL, deleted_at INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, session_id TEXT);
    CREATE TABLE background_tasks (id TEXT PRIMARY KEY, task TEXT NOT NULL);
    CREATE TABLE effects (kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, generation INTEGER NOT NULL, due_at INTEGER NOT NULL, cooldown_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, key));
  `)
  appDb.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, NULL)').run(convId, '排查对账超时问题', sessionMain, '/repo/viva', 'deepseek-v4', 1_700_000_006_000)
  appDb.prepare('INSERT INTO messages VALUES (1, ?, 0, ?)').run(convId, sessionMain)
  appDb.prepare('INSERT INTO background_tasks VALUES (?, ?)').run(sessionTask, JSON.stringify({
    id: sessionTask, segmentId: convId, title: '后台跑回归测试', cwd: '/repo/viva', status: 'failed', startedAt: 1_700_000_007_000, endedAt: 1_700_000_010_000,
  }))
  appDb.prepare('INSERT INTO effects VALUES (?, ?, ?, 1, ?, 0, 2)').run('task.report', 'rep-1', JSON.stringify({ taskId: sessionTask }), Date.now() - 5000)
  appDb.close()

  // 2.5 Seed memory/memory.db in Viva's real subdirectory (userData/memory/memory.db)
  const memoryDir = path.join(dir, 'memory')
  fs.mkdirSync(memoryDir, { recursive: true })
  fs.writeFileSync(path.join(memoryDir, 'memory.db'), Buffer.alloc(4096, 1))

  // 3. Seed diagnostics/ with identity.json + cross-component JSONL spans
  const diagDir = path.join(dir, 'diagnostics')
  fs.mkdirSync(diagDir, { recursive: true })
  const identity = newDiagnosticIdentity()
  fs.writeFileSync(path.join(diagDir, 'identity.json'), JSON.stringify(identity))
  const traceId = 'abcdef0123456789abcdef0123456789'
  const rootSpan = '11111111111111111111111111111111'
  const childSpan = '22222222222222222222222222222222'
  const aliasedSession = diagnosticAlias(identity, sessionMain)
  const aliasedOtherSession = diagnosticAlias(identity, 'sess-other-9999')
  const aliasedConv = diagnosticAlias(identity, convId)
  const aliasedTask = diagnosticAlias(identity, sessionTask)
  const runAlias = diagnosticAlias(identity, identity.runId)
  const procAlias = diagnosticAlias(identity, 'proc-1')

  const backendLines = [
    {
      schemaVersion: 1, time: new Date(1_700_000_004_000).toISOString(), sequence: 1, component: 'backend',
      event: 'operation.start', operation: 'conversation.send', stage: 'sending',
      traceId, spanId: rootSpan, processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { sessionId: aliasedSession, conversationId: aliasedConv },
    },
    {
      schemaVersion: 1, time: new Date(1_700_000_004_900).toISOString(), sequence: 2, component: 'backend',
      event: 'operation.end', operation: 'conversation.send', stage: 'complete', outcome: 'completed',
      traceId, spanId: rootSpan, processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { sessionId: aliasedSession, conversationId: aliasedConv }, metrics: { durationMs: 900 },
    },
    {
      // Belongs to ANOTHER session in the same conversation — must NOT bleed into sessionMain's timeline!
      schemaVersion: 1, time: new Date(1_700_000_004_500).toISOString(), sequence: 3, component: 'backend',
      event: 'operation.end', operation: 'conversation.send', stage: 'complete', outcome: 'completed',
      traceId: '88888888888888888888888888888888', spanId: '44444444444444444444444444444444',
      processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { sessionId: aliasedOtherSession, conversationId: aliasedConv }, metrics: { durationMs: 100 },
    },
    {
      // Conversation-level event with NO concrete sessionId/taskId — SHOULD appear with scope='conversation'.
      schemaVersion: 1, time: new Date(1_700_000_004_600).toISOString(), sequence: 4, component: 'backend',
      event: 'operation.end', operation: 'conversation.rename', stage: 'complete', outcome: 'completed',
      traceId: '77777777777777777777777777777777', spanId: '55555555555555555555555555555555',
      processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { conversationId: aliasedConv }, metrics: { durationMs: 50 },
    },
  ]
  const memoryLines = [
    {
      schemaVersion: 1, time: new Date(1_700_000_004_200).toISOString(), sequence: 1, component: 'memory',
      event: 'operation.slow', operation: 'memory.recall', stage: 'fusion', outcome: 'timed_out', reason: 'timeout',
      traceId, spanId: childSpan, parentSpanId: rootSpan, processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { sessionId: aliasedSession }, metrics: { durationMs: 2400 },
    },
    {
      schemaVersion: 1, time: new Date(1_700_000_009_500).toISOString(), sequence: 2, component: 'dsh',
      event: 'operation.end', operation: 'task', stage: 'failed', outcome: 'failed', reason: 'aborted',
      traceId: '99999999999999999999999999999999', spanId: '33333333333333333333333333333333',
      processInstanceId: procAlias, diagnosticRunId: runAlias,
      appVersion: '0.4.0', platform: 'darwin', arch: 'arm64',
      identities: { taskId: aliasedTask }, metrics: { durationMs: 3100 },
    },
  ]
  fs.writeFileSync(path.join(diagDir, 'backend-11111111-2222-3333-4444-555555555555.jsonl'), backendLines.map(x => JSON.stringify(x)).join('\n') + '\n')
  fs.writeFileSync(path.join(diagDir, 'memory-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl'), memoryLines.map(x => JSON.stringify(x)).join('\n') + '\n')

  return { sessionMain, sessionTask, convId, traceId, aliasedSession, aliasedTask }
}

test('defaultVivaDataDir resolves platform paths and respects VIVA_DATA_DIR override', () => {
  assert.equal(defaultVivaDataDir('darwin', {}, '/Users/alice'), path.join('/Users/alice', 'Library', 'Application Support', 'Viva'))
  assert.equal(defaultVivaDataDir('win32', { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, 'C:\\Users\\alice'), path.join('C:\\Users\\alice\\AppData\\Roaming', 'Viva'))
  assert.equal(defaultVivaDataDir('linux', { XDG_CONFIG_HOME: '/tmp/xdg' }, '/home/alice'), path.join('/tmp/xdg', 'Viva'))
  assert.equal(defaultVivaDataDir('darwin', { VIVA_DATA_DIR: '/custom/viva-data' }, '/Users/alice'), path.resolve('/custom/viva-data'))
})

test('observer store correlates trace.db v3, app.db, and HMAC-aliased diagnostics with exact prompt delta and span tree', (t) => {
  const { dir } = scratch(t, 'observe-data-')
  const emptyStore = createObserverStore(dir)
  assert.equal(emptyStore.overview().storage.traceDb.exists, false)
  assert.deepEqual(emptyStore.problems().calls, [])
  assert.deepEqual(emptyStore.sessions(), [])

  const fx = seedFixtureDataDir(dir)
  const store = createObserverStore(dir)

  // Overview
  const ov = store.overview()
  assert.equal(ov.storage.traceDb.contractVersion, 3)
  assert.equal(ov.storage.traceDb.unsupportedVersion, null)
  assert.equal(ov.storage.traceDb.callCount, 3)
  assert.equal(ov.storage.traceDb.stepCount, 2) // 2 tool steps tracked in narrow step_meta index
  assert.equal(ov.storage.appDb.conversationCount, 1)
  assert.equal(ov.storage.appDb.taskCount, 1)
  assert.equal(ov.storage.appDb.pendingEffectsCount, 1)
  assert.equal(ov.storage.appDb.retryingEffectsCount, 1)
  assert.equal(ov.storage.appDb.readError, null)
  assert.equal(ov.storage.traceDb.readError, null)
  assert.equal(ov.storage.memoryDb.exists, true)
  assert.equal(ov.storage.memoryDb.totalBytes, 4096)
  assert.equal(ov.storage.diagnostics.hasIdentity, true)
  assert.equal(ov.problemCounts.failedOrSlowCalls, 2)
  assert.equal(ov.problemCounts.failedSteps, 1)
  assert.equal(ov.problemCounts.diagnosticProblems, 2)

  // Problems
  const probs = store.problems({ slowCallMs: 10_000 })
  assert.equal(probs.calls.length, 2)
  assert.equal(probs.calls[0]?.session.title, '后台跑回归测试')
  assert.ok(probs.calls[1]?.reasons.includes('retry×2'))
  assert.equal(probs.steps.length, 1)
  assert.equal(probs.steps[0]?.errorCode, 'ABORTED')
  assert.equal(probs.effects.length, 1)
  // HMAC reverse alias resolved real conversation/task titles on diagnostic problems!
  assert.equal(probs.diagnostics.some(d => d.resolved.sessionId?.title === '排查对账超时问题'), true)
  assert.equal(probs.diagnostics.some(d => d.resolved.taskId?.title === '后台跑回归测试'), true)

  // Sessions & unified timeline
  const allSessions = store.sessions()
  assert.equal(allSessions.length, 2)
  assert.equal(store.sessions({ filter: 'task' }).length, 1)
  assert.equal(store.sessions({ filter: 'main' }).length, 1)

  const timeline = store.sessionTimeline(fx.sessionMain)
  assert.equal(timeline.session.title, '排查对账超时问题')
  assert.equal(timeline.summary.callCount, 2)
  assert.equal(timeline.summary.stepCount, 2)
  assert.equal(timeline.summary.diagCount, 4, 'includes 3 session events + 1 conversation-level event, excluding sibling session events')
  const diagItems = timeline.items.filter(it => it.itemKind === 'diagnostic')
  assert.equal(diagItems.some(it => it.record.traceId === '88888888888888888888888888888888'), false, 'must not bleed another session in the same conversation')
  assert.equal(diagItems.find(it => it.record.traceId === '77777777777777777777777777777777')?.scope, 'conversation')
  assert.equal(diagItems.find(it => it.record.traceId === fx.traceId)?.scope, 'session')

  // Lazy call detail + Prompt Delta vs previous step
  const step2Detail = store.callDetail(fx.sessionMain, 1, 2)
  assert.ok(step2Detail?.detail.request)
  assert.equal(step2Detail.deltaTruncated, false)
  assert.deepEqual(step2Detail.previousStep, { turn: 1, step: 1 })
  assert.equal(step2Detail.unchangedPrefixCount, 2, 'reuses system + user message prefix from step 1')
  assert.deepEqual(step2Detail.changedMessageIndices, [2, 3], 'highlights only newly added messages 2 and 3')

  // Step detail
  const stepDet = store.stepDetail(fx.sessionTask, 1)
  assert.equal(stepDet?.name, 'bash')
  assert.equal(stepDet?.meta, 'ABORTED')

  // Cross-process Span Tree (including inferred startAt = at - durationMs for operation.slow without start event)
  const tree = store.traceTree(fx.traceId)
  assert.ok(tree)
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0]?.component, 'backend')
  assert.equal(tree.roots[0]?.children.length, 1)
  assert.equal(tree.roots[0]?.children[0]?.component, 'memory')
  assert.equal(tree.roots[0]?.children[0]?.reason, 'timeout')
  assert.equal(tree.roots[0]?.children[0]?.startAt, 1_700_000_004_200 - 2400)
  assert.equal(tree.roots[0]?.children[0]?.endAt, 1_700_000_004_200)
  assert.equal(tree.endAt, 1_700_000_004_900)
  assert.equal(tree.linkedSessions[0]?.sessionId, fx.sessionMain)

  // Span Tree must NOT falsely link an older session's event to the conversation's newer active session!
  const otherTree = store.traceTree('88888888888888888888888888888888')
  assert.ok(otherTree)
  assert.equal(otherTree.linkedSessions.some(s => s.sessionId === fx.sessionMain), false)
  assert.equal(otherTree.roots[0]?.parentMissing, false)

  // Quick Jump resolves raw sessionId, conversationId, HMAC alias, and traceId
  assert.deepEqual(store.jump(fx.sessionMain), { kind: 'session', sessionId: fx.sessionMain })
  assert.deepEqual(store.jump(fx.convId), { kind: 'session', sessionId: fx.sessionMain })
  assert.deepEqual(store.jump(fx.aliasedSession), { kind: 'session', sessionId: fx.sessionMain })
  assert.deepEqual(store.jump(fx.traceId), { kind: 'trace', traceId: fx.traceId })
  assert.deepEqual(store.jump('对账超时'), { kind: 'search', query: '对账超时' })
})

test('observer rejects legacy v2 trace.db without scanning or mutating it and prompts user to delete', (t) => {
  const { dir } = scratch(t, 'observe-v2-')
  const file = path.join(dir, 'trace.db')
  const raw = new DatabaseSync(file)
  raw.exec(`
    CREATE TABLE calls (
      session_id TEXT NOT NULL, turn INTEGER NOT NULL, step INTEGER NOT NULL, at INTEGER NOT NULL,
      status TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, attempts INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, duration_ms INTEGER, request_json TEXT, PRIMARY KEY (session_id, turn, step)
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('contract_version', '2');
  `)
  raw.prepare('INSERT INTO calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'v2-sess', 1, 1, 1000, 'completed', 'deepseek', 'v4', 1, 50, 10, 100, '{}',
  )
  raw.close()

  const store = createObserverStore(dir)
  const ov = store.overview()
  assert.equal(ov.storage.traceDb.contractVersion, 2)
  assert.equal(ov.storage.traceDb.unsupportedVersion, 'legacy')
  assert.equal(ov.storage.traceDb.filePath, file)
  assert.equal(ov.storage.traceDb.callCount, 0)
  assert.deepEqual(store.problems().calls, [])
  assert.deepEqual(store.sessions(), [])
  assert.equal(store.callDetail('v2-sess', 1, 1), null)

  // Newer contract_version (e.g. v4) must report 'newer' instead of 'legacy' so UI never asks to delete it!
  const bump = new DatabaseSync(file)
  bump.prepare("UPDATE meta SET value = '4' WHERE key = 'contract_version'").run()
  bump.close()
  assert.equal(store.overview().storage.traceDb.unsupportedVersion, 'newer')
})

test('observer paginates long timelines, disables prompt delta when messages are elided, and surfaces DB read errors', (t) => {
  const { dir } = scratch(t, 'observe-bounds-')
  const trace = openTraceDb({ file: path.join(dir, 'trace.db') })

  // 1. Seed 30 steps with a 1ms clock skew across page boundary (seq 10 has a slightly newer timestamp than seq 11)
  const bigSteps = Array.from({ length: 30 }, (_, idx) => {
    const seq = idx + 1
    let at = 1_700_000_000_000 + seq * 1000
    if (seq === 10) at = 1_700_000_011_001
    if (seq === 11) at = 1_700_000_011_000
    return {
      seq,
      at,
      kind: 'tool' as const,
      callId: `c-${seq}`,
      name: 'read',
      args: { file_path: `file-${seq}.ts` },
      status: 'completed',
      result: { content: 'ok' },
    }
  })
  trace.recordSteps('sess-paged', bigSteps)

  // 1b. Seed 201 steps sharing the EXACT SAME millisecond timestamp
  trace.recordSteps('sess-same-ms', Array.from({ length: 201 }, (_, idx) => ({
    seq: idx + 1,
    at: 1_700_000_500_000,
    kind: 'tool' as const,
    callId: `sm-${idx + 1}`,
    name: 'read',
    args: { file_path: `same-${idx + 1}.ts` },
    status: 'completed',
    result: { content: 'ok' },
  })))

  // 2. Seed two 6-message calls where EXACTLY 1 middle message (index 2) is elided by boundModelCallDetail
  // (array length stays 6 because the omitted-messages marker occupies 1 slot!)
  const bigChunk = 'x'.repeat(1_050_000)
  const msgs1 = Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `m${i}-${bigChunk}` }))
  const msgs2 = [...msgs1.slice(0, 2), { role: 'user', content: `m2-changed-${bigChunk}` }, ...msgs1.slice(3)]
  trace.recordCall(
    { sessionId: 'sess-elide', turn: 1, step: 1, at: 1_700_000_100_000, status: 'completed', provider: 'deepseek', model: 'v4', attempts: 1, inputTokens: 10, outputTokens: 10, durationMs: 100 },
    { provider: 'deepseek', model: 'v4', config: {}, messages: msgs1, tools: [] },
  )
  trace.recordCall(
    { sessionId: 'sess-elide', turn: 1, step: 2, at: 1_700_000_101_000, status: 'completed', provider: 'deepseek', model: 'v4', attempts: 1, inputTokens: 10, outputTokens: 10, durationMs: 100 },
    { provider: 'deepseek', model: 'v4', config: {}, messages: msgs2, tools: [] },
  )
  trace.close()

  // Also seed a diagnostic event for a pruned background task (no background_tasks row in app.db!)
  const diagDir = path.join(dir, 'diagnostics')
  fs.mkdirSync(diagDir, { recursive: true })
  const identity = newDiagnosticIdentity()
  fs.writeFileSync(path.join(diagDir, 'identity.json'), JSON.stringify(identity))
  fs.writeFileSync(path.join(diagDir, 'dsh-aaaaaaaa-bbbb-cccc-dddd-ffffffffffff.jsonl'), JSON.stringify({
    schemaVersion: 1, time: new Date(1_700_000_300_000).toISOString(), sequence: 1, component: 'dsh',
    event: 'operation.end', operation: 'task', stage: 'complete', outcome: 'completed',
    traceId: '55555555555555555555555555555555', spanId: '66666666666666666666666666666666',
    identities: { taskId: diagnosticAlias(identity, 'pruned-task-777') },
  }) + '\n')

  const store = createObserverStore(dir)
  // Pagination with 1ms clock skew across page boundary -> strictly monotonic chronological order WITHOUT resorting!
  const p1 = store.sessionTimeline('sess-paged', { limit: 20 })
  assert.equal(p1.summary.stepCount, 30)
  assert.equal(p1.items.length, 20)
  assert.equal(p1.hasMore, true)
  assert.ok(p1.nextCursor)

  // Insert a brand-new live call (at = 9_999_999_999_999) AND an older call (at = 1_700_000_005_500) between pages:
  // page 2 MUST include the older call in exact chronological order and EXCLUDE the newer live call!
  const liveWriter = openTraceDb({ file: path.join(dir, 'trace.db') })
  liveWriter.recordCall(
    { sessionId: 'sess-paged', turn: 1, step: 1, at: 1_700_000_005_500, status: 'completed', provider: 'deepseek', model: 'v4', attempts: 1, inputTokens: 1, outputTokens: 1, durationMs: 50 },
    { provider: 'deepseek', model: 'v4', config: {}, messages: [{ role: 'user', content: 'older' }], tools: [] },
  )
  liveWriter.recordCall(
    { sessionId: 'sess-paged', turn: 9, step: 1, at: 9_999_999_999_999, status: 'completed', provider: 'deepseek', model: 'v4', attempts: 1, inputTokens: 1, outputTokens: 1, durationMs: 50 },
    { provider: 'deepseek', model: 'v4', config: {}, messages: [{ role: 'user', content: 'brand new live' }], tools: [] },
  )
  // Also seed a retried-only (fast, completed, attempts=2) session to verify filter='errors' includes it
  liveWriter.recordCall(
    { sessionId: 'sess-retried-only', turn: 1, step: 1, at: 1_700_000_400_000, status: 'completed', provider: 'deepseek', model: 'v4', attempts: 2, inputTokens: 10, outputTokens: 10, durationMs: 200 },
    { provider: 'deepseek', model: 'v4', config: {}, messages: [{ role: 'user', content: 'retry' }], tools: [] },
  )
  liveWriter.close()

  const p2 = store.sessionTimeline('sess-paged', { limit: 20, cursor: p1.nextCursor })
  assert.equal(p2.items.length, 11, '10 older steps + 1 genuinely older call; brand-new live call excluded')
  assert.equal(p2.hasMore, false)
  assert.equal(p2.nextCursor, null)
  const combined = [...p2.items, ...p1.items]
  assert.equal(combined.some(it => it.itemKind === 'call' && it.call.turn === 9), false, 'live call newer than cursor must not leak into older page')
  assert.equal(combined.some(it => it.itemKind === 'call' && it.call.turn === 1), true, 'older call before cursor appears in page 2')
  for (let i = 1; i < combined.length; i += 1) {
    assert.ok(combined[i - 1]!.at <= combined[i]!.at, `combined timeline must be strictly non-decreasing in timestamp at index ${i}`)
  }
  const combinedStepSeqs = combined.filter(it => it.itemKind === 'step').map(it => it.seq)
  assert.equal(new Set(combinedStepSeqs).size, 30, 'all 30 unique steps present with zero drops or duplicates')

  // Retried-only fast completed session appears under filter='errors'
  assert.equal(store.sessions({ filter: 'errors' }).some(s => s.session.sessionId === 'sess-retried-only'), true)

  // Pagination on 201 same-millisecond steps -> 200 on page 1, 1 on page 2, 0 drops, strictly ascending seq without resorting
  const sm1 = store.sessionTimeline('sess-same-ms', { limit: 200 })
  assert.equal(sm1.items.length, 200)
  assert.equal(sm1.hasMore, true)
  assert.ok(sm1.nextCursor)
  const sm2 = store.sessionTimeline('sess-same-ms', { limit: 200, cursor: sm1.nextCursor })
  assert.equal(sm2.items.length, 1)
  assert.equal(sm2.hasMore, false)
  const smSeqs = [...sm2.items, ...sm1.items].map(it => (it.itemKind === 'step' ? it.seq : -1))
  assert.deepEqual(smSeqs, Array.from({ length: 201 }, (_, i) => i + 1))

  // Elided prompt delta safety even when count === 1 (same array length!)
  const elided = store.callDetail('sess-elide', 1, 2)
  assert.ok(elided?.detail.request)
  assert.equal(elided.detail.request.messages.length, 6)
  assert.equal(elided.deltaTruncated, true)
  assert.deepEqual(elided.changedMessageIndices, [])

  // Pruned background task still correlates taskId diagnostics without background_tasks row
  const prunedTl = store.sessionTimeline('pruned-task-777')
  assert.equal(prunedTl.summary.diagCount, 1)
  assert.equal(prunedTl.items[0]?.itemKind, 'diagnostic')

  // Fair per-component tail budget across 5 active >1.1 MiB diagnostic files + parentMissing + completed/external_wake non-problem
  const { dir: fairDir } = scratch(t, 'observe-diag-fair-')
  const fairDiagDir = path.join(fairDir, 'diagnostics')
  fs.mkdirSync(fairDiagDir, { recursive: true })
  const fairTrace = '1234567890abcdef1234567890abcdef'
  const rootSpanId = 'aaaa0000000000000000000000000001'
  const padLine = JSON.stringify({
    schemaVersion: 1, time: new Date(1_700_000_000_000).toISOString(), sequence: 0, component: 'shell',
    event: 'operation.progress', operation: 'ipc', traceId: '00000000000000000000000000000000', spanId: '00000000000000000000000000000001',
    metrics: { bytes: 12345 },
  }) + '\n'
  const padBlock = padLine.repeat(Math.ceil((1_150_000) / padLine.length))
  const comps = [
    { comp: 'memory', file: 'memory-00000000-0000-0000-0000-000000000001.jsonl', spanId: rootSpanId, parentSpanId: undefined, mtimeOffset: 0 },
    { comp: 'shell', file: 'shell-00000000-0000-0000-0000-000000000002.jsonl', spanId: 'aaaa0000000000000000000000000002', parentSpanId: rootSpanId, mtimeOffset: 10 },
    { comp: 'renderer', file: 'renderer-00000000-0000-0000-0000-000000000003.jsonl', spanId: 'aaaa0000000000000000000000000003', parentSpanId: rootSpanId, mtimeOffset: 20 },
    { comp: 'backend', file: 'backend-00000000-0000-0000-0000-000000000004.jsonl', spanId: 'aaaa0000000000000000000000000004', parentSpanId: rootSpanId, mtimeOffset: 30 },
    { comp: 'dsh', file: 'dsh-00000000-0000-0000-0000-000000000005.jsonl', spanId: 'aaaa0000000000000000000000000005', parentSpanId: rootSpanId, mtimeOffset: 40 },
  ]
  for (const c of comps) {
    const tailEvent = JSON.stringify({
      schemaVersion: 1, time: new Date(1_700_001_000_000 + c.mtimeOffset).toISOString(), sequence: 999, component: c.comp,
      event: 'operation.end', operation: 'memory.daily', stage: 'waiting', outcome: 'completed', reason: 'external_wake',
      traceId: fairTrace, spanId: c.spanId, ...(c.parentSpanId ? { parentSpanId: c.parentSpanId } : {}),
    }) + '\n'
    const extraOrphan = c.comp === 'dsh'
      ? JSON.stringify({
        schemaVersion: 1, time: new Date(1_700_001_000_050).toISOString(), sequence: 1000, component: 'dsh',
        event: 'operation.end', operation: 'tool', outcome: 'completed',
        traceId: 'fedcba9876543210fedcba9876543210', spanId: 'bbbb0000000000000000000000000002', parentSpanId: 'bbbb0000000000000000000000000001',
      }) + '\n' + JSON.stringify({
        schemaVersion: 1, time: new Date(1_700_001_000_060).toISOString(), sequence: 1001, component: 'shell',
        event: 'process.exit', operation: 'process', reason: 'process_exited',
        traceId: 'cccc0000000000000000000000000001', spanId: 'cccc0000000000000000000000000002',
      }) + '\n' + JSON.stringify({
        schemaVersion: 1, time: new Date(1_700_001_000_070).toISOString(), sequence: 1002, component: 'memory',
        event: 'operation.progress', operation: 'memory.intake', stage: 'failed',
        traceId: 'dddd0000000000000000000000000001', spanId: 'dddd0000000000000000000000000002',
      }) + '\n'
      : ''
    const filePath = path.join(fairDiagDir, c.file)
    fs.writeFileSync(filePath, padBlock + tailEvent + extraOrphan)
    const tSec = (1_700_001_000_000 + c.mtimeOffset) / 1000
    fs.utimesSync(filePath, tSec, tSec)
  }
  const fairStore = createObserverStore(fairDir)
  const fairTree = fairStore.traceTree(fairTrace)
  assert.ok(fairTree, 'all 5 >1.1 MiB active components must receive tail budget without starving the 5th root component')
  assert.equal(fairTree.roots.length, 1)
  assert.equal(fairTree.roots[0]?.component, 'memory')
  assert.equal(fairTree.roots[0]?.children.length, 4)
  assert.equal(fairTree.roots[0]?.isProblem, false, 'completed/external_wake is normal waiting, not a problem')
  const orphanTree = fairStore.traceTree('fedcba9876543210fedcba9876543210')
  assert.equal(orphanTree?.roots[0]?.parentMissing, true, 'orphan span with absent parent marks parentMissing=true')
  // process.exit/process_exited and stage='failed' without outcome MUST be classified as problems
  const fairProblems = fairStore.diagnostics({ onlyProblems: true }).items
  assert.equal(fairProblems.some(r => r.event === 'process.exit' && r.reason === 'process_exited'), true)
  assert.equal(fairProblems.some(r => r.event === 'operation.progress' && r.stage === 'failed'), true)
  assert.equal(fairProblems.some(r => r.traceId === fairTrace), false, 'completed/external_wake stays non-problem')

  // Corrupt DB surfaces readError instead of looking like a healthy empty DB
  const { dir: badDir } = scratch(t, 'observe-corrupt-')
  fs.writeFileSync(path.join(badDir, 'trace.db'), 'not-a-valid-sqlite-database')
  const badOv = createObserverStore(badDir).overview()
  assert.equal(badOv.storage.traceDb.exists, true)
  assert.ok(badOv.storage.traceDb.readError, 'corrupt DB must report readError')
})

test('HTTP server serves loopback-only read-only API, enforces Host & method guards, and never blocks WAL checkpointing', async (t) => {
  const { dir, defer } = scratch(t, 'observe-http-')
  const fx = seedFixtureDataDir(dir)
  const server = await startObserveServer({ dataDir: dir, port: 0 })
  defer(() => server.close())

  // Static UI with strict CSP
  const html = await httpRequest(server.port, '/')
  assert.equal(html.status, 200)
  assert.match(String(html.headers['content-security-policy']), /default-src 'self'/)
  assert.match(html.body, /Viva Observe/)

  // Security guards: non-GET rejected, non-loopback Host rejected, path traversal rejected
  assert.equal((await httpRequest(server.port, '/api/overview', { method: 'POST' })).status, 405)
  assert.equal((await httpRequest(server.port, '/api/overview', { host: 'evil.example.com' })).status, 403)
  assert.equal((await httpRequest(server.port, '/../../package.json')).status, 404)
  assert.equal((await httpRequest(server.port, '/api/trace?traceId=not-hex')).status, 400)
  assert.equal((await httpRequest(server.port, '/api/call?sessionId=x&turn=0&step=1')).status, 400)

  // Live API endpoints
  const ovRes = await httpRequest(server.port, '/api/overview')
  assert.equal(ovRes.status, 200)
  assert.equal(JSON.parse(ovRes.body).storage.traceDb.contractVersion, 3)

  const callRes = await httpRequest(server.port, `/api/call?sessionId=${encodeURIComponent(fx.sessionMain)}&turn=1&step=2`)
  assert.equal(callRes.status, 200)
  assert.deepEqual(JSON.parse(callRes.body).changedMessageIndices, [2, 3])

  const traceRes = await httpRequest(server.port, `/api/trace?traceId=${fx.traceId}`)
  assert.equal(traceRes.status, 200)
  assert.equal(JSON.parse(traceRes.body).roots[0].children[0].component, 'memory')

  // Prove observer does NOT keep SQLite read locks open after requests finish: WAL checkpoint succeeds unblocked!
  const writer = new DatabaseSync(path.join(dir, 'trace.db'))
  defer(() => writer.close())
  writer.exec('PRAGMA busy_timeout = 0;')
  const ckpt = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
  assert.equal(ckpt.busy, 0, 'short-lived read-only connections never block Viva WAL checkpoints')
})
