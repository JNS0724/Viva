import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openTraceDb, traceStepDigest } from '../plugins/trace/lib/store.ts'
import { readSessionTrace } from '../src/backend/dsh-log.ts'
import type { ModelCallSummary, ModelRequest } from '../src/shared/trace.ts'

const SESSION = '11111111-2222-3333-4444-555555555555'
const call: ModelCallSummary = {
  sessionId: SESSION, turn: 1, step: 1, at: 1000, status: 'running', provider: 'deepseek', model: 'deepseek-v4',
  attempts: 1, inputTokens: null, outputTokens: null, durationMs: null,
}
const request: ModelRequest = {
  provider: 'deepseek', model: 'deepseek-v4', config: { provider: 'deepseek', model: 'deepseek-v4' },
  messages: [
    { role: 'system', content: [{ type: 'text', text: '你是 Viva' }] },
    { role: 'developer', content: [{ type: 'tool-addition', toolName: 'read' }] },
    { role: 'user', content: [{ type: 'text', text: '长'.repeat(100_000) }] },
  ],
  tools: [{ name: 'read', input_schema: { type: 'object' } }],
}

function store(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-model-'))
  const db = openTraceDb({ file: path.join(dir, 'trace.db') })
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return db
}

test('model requests retain every role and full text while settlement replaces only summary metadata', (t) => {
  const db = store(t)
  db.recordCall(call, request)
  db.recordCall({ ...call, status: 'completed', inputTokens: 1200, outputTokens: 80, durationMs: 3400, attempts: 2 })

  const detail = db.callOf(SESSION, 1, 1)
  assert.equal(detail?.call.status, 'completed')
  assert.equal(detail?.call.attempts, 2)
  assert.equal(detail?.call.inputTokens, 1200)
  assert.equal(detail?.request?.messages.length, 3)
  assert.equal((detail?.request?.messages[2] as { content: Array<{ text: string }> }).content[0].text.length, 100_000)
  assert.deepEqual(db.callsOf(SESSION).map(item => item.status), ['completed'])
  assert.equal(db.callSummaryOf(SESSION, 1, 1)?.attempts, 2)
  assert.equal(db.callSummaryOf(SESSION, 1, 99), null)
})

test('summary queries do not read or decompress cold request payloads', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-summary-'))
  const file = path.join(dir, 'trace.db')
  const db = openTraceDb({ file })
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  db.recordCall(call, request)

  const raw = new DatabaseSync(file)
  try {
    raw.prepare('UPDATE session_blobs SET data = ? WHERE session_id = ?').run(Buffer.from('not-valid-zstd'), SESSION)
  } finally {
    raw.close()
  }

  assert.equal(db.callSummaryOf(SESSION, 1, 1)?.model, 'deepseek-v4')
  assert.equal(db.callsOf(SESSION)[0]?.status, 'running')
  assert.equal(db.callOf(SESSION, 1, 1)?.request, null)
  assert.equal(db.callOfBounded(SESSION, 1, 1)?.request, null)
})

test('recordCall strips oversized inline base64 payloads while callOfBounded keeps full schemas/prompts up to emergency OOM limits', (t) => {
  const db = store(t)
  const inlineImage = 'B'.repeat(50_000)
  const longPrompt = '上下文'.repeat(100_000) // 300k chars: preserved intact
  const largeSchemaTools = Array.from({ length: 40 }, (_, i) => ({
    name: `mcp_tool_${i}`,
    description: 'tool description',
    input_schema: { type: 'object', properties: { payload: { type: 'string', description: 'S'.repeat(8_000) } } },
  }))
  const runawayToolText = '输出'.repeat(1_200_000) // 2.4M chars: exceeds 2M single-string OOM guard
  db.recordCall(call, {
    ...request,
    tools: largeSchemaTools,
    messages: [
      { role: 'system', content: longPrompt },
      { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: inlineImage }, { type: 'text', text: '分析截图' }] },
      { role: 'tool', content: runawayToolText },
    ],
  })

  const stored = db.callOf(SESSION, 1, 1)
  const userContent = (stored?.request?.messages[1] as { content: Array<Record<string, unknown>> }).content
  assert.equal(userContent[0]?.data, undefined)
  assert.equal(userContent[0]?.omittedChars, inlineImage.length)
  assert.equal(userContent[1]?.text, '分析截图')

  const bounded = db.callOfBounded(SESSION, 1, 1)
  assert.equal((bounded?.request?.messages[0] as { content: string }).content, longPrompt, '300k prompt preserved intact')
  assert.deepEqual(bounded?.request?.tools, largeSchemaTools, 'large MCP tool input_schemas preserved intact')
  const toolText = (bounded?.request?.messages[2] as { content: string }).content
  assert.ok(toolText.length < runawayToolText.length, 'multi-MB runaway string is head+tail bounded')
  assert.ok(toolText.startsWith('输出') && toolText.endsWith('输出'))

  const skippedOversized = db.callOfBounded(SESSION, 1, 1, 128)
  assert.equal(skippedOversized?.call.model, 'deepseek-v4')
  assert.equal(skippedOversized?.request, null, 'SQLite length guard skips materializing rows exceeding parse budget')
})

test('restored traces include model nodes in timestamp order and omit calls beyond the read boundary', async t => {
  const db = store(t)
  db.recordCall(call, request)
  db.recordCall({ ...call, step: 2, at: 3000, status: 'completed' }, { ...request, messages: [] })
  db.recordSteps(SESSION, [{ seq: 2, at: 2000, kind: 'thought', text: '先读文件' }])

  const { trace, available } = await readSessionTrace({ dshHome: path.join(os.tmpdir(), 'no-dsh'), traceDb: db, sessionIds: [SESSION], until: 2500 })
  assert.equal(available, true)
  assert.deepEqual(trace.timeline.map(item => item.kind), ['model', 'thought'])
  assert.equal(trace.modelCalls[`${SESSION}:1:1`].model, 'deepseek-v4')
})

test('erasing a native step also erases requests that could carry its content in later prompts', t => {
  const db = store(t)
  const step = { seq: 2, at: 2000, kind: 'thought' as const, text: '需要擦除的内容' }
  db.recordSteps(SESSION, [step])
  db.recordCall(call, request)

  assert.equal(db.eraseSteps(SESSION, [{ seq: step.seq, digest: traceStepDigest(step) }]), true)
  assert.equal(db.callOf(SESSION, 1, 1), null)
  assert.deepEqual(db.stepsOf(SESSION), [])
})

test('plain, failed and in-flight model calls cannot republish a withdrawn request until verified cold cleanup', t => {
  const db = store(t)
  db.recordCall(call, request)
  db.recordCall({ ...call, step: 2, status: 'failed' }, request)
  db.recordCall({ ...call, step: 3, status: 'completed' }, request)
  db.eraseSessionRequests('cut-a', [SESSION])
  assert.deepEqual(db.callsOf(SESSION), [])
  db.recordCall({ ...call, status: 'failed' })
  db.recordCall({ ...call, step: 4 }, request)
  assert.equal(db.callOf(SESSION, 1, 4), null)
  const fork = '99999999-2222-3333-4444-555555555555'
  db.recordCall({ ...call, sessionId: fork }, request)
  db.eraseSessionRequests('cut-b', [SESSION])
  db.eraseSessionRequests('cut-a', [SESSION, fork], true)
  assert.deepEqual(db.callsOf(fork), [])
  db.recordCall({ ...call, step: 5 }, request)
  assert.equal(db.callOf(SESSION, 1, 5), null)
  db.eraseSessionRequests('cut-b', [SESSION], true)
  db.recordCall({ ...call, turn: 2 }, { ...request, messages: [] })
  db.eraseSessionRequests('cut-a', [SESSION])
  assert.deepEqual(db.callOf(SESSION, 2, 1)?.request?.messages, [])
})
