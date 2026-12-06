import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scratch } from './fixtures/scratch.js'
import { CONTRACT_VERSION, openTraceDb, traceStepDigest } from '../plugins/trace/lib/store.ts'
import { codePointLength, encodeStepArgs, encodeStepResult, MAX_STEP_FIELD_BYTES } from '../plugins/trace/lib/codec.ts'
import { APP_PLUGINS, backendAppPlugins, CONTRACTS, installedDshVersion, resolvePlugins } from '../src/backend/app-plugins.ts'
import { sideEffectsOf } from '../src/backend/side-effects.ts'
import type { ModelCallSummary, ModelRequest } from '../src/shared/trace.ts'

function makeCall(overrides: Partial<ModelCallSummary> = {}): ModelCallSummary {
  return {
    sessionId: 's-1', turn: 1, step: 1, at: 1000, status: 'running',
    provider: 'deepseek', model: 'deepseek-v4', attempts: 1,
    inputTokens: null, outputTokens: null, durationMs: null,
    ...overrides,
  }
}

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    provider: 'deepseek', model: 'deepseek-v4',
    config: { provider: 'deepseek', model: 'deepseek-v4' },
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'read', input_schema: { type: 'object' } }],
    ...overrides,
  }
}

function makeChunk(seed: number, len = 800): string {
  let s = ''
  let x = (seed * 2654435761 + 17) >>> 0
  for (let i = 0; i < len; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    s += String.fromCharCode(33 + (x % 90))
  }
  return s
}

function createLegacyV2Db(file: string, opts?: { holds?: Array<[string, string]>, done?: string[], leaveWalOpen?: boolean }) {
  const raw = new DatabaseSync(file)
  raw.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
      call_id TEXT, name TEXT, args TEXT, text TEXT, status TEXT, result TEXT, PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE calls (
      session_id TEXT NOT NULL, turn INTEGER NOT NULL, step INTEGER NOT NULL, at INTEGER NOT NULL,
      status TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, attempts INTEGER NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, duration_ms INTEGER, request_json TEXT,
      PRIMARY KEY (session_id, turn, step)
    );
    CREATE TABLE request_erasure_holds (effect TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (effect, session_id));
    CREATE TABLE request_erasure_done (effect TEXT PRIMARY KEY);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('contract_version', '2');
  `)
  const insCall = raw.prepare('INSERT INTO calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
  for (let i = 1; i <= 15; i += 1) {
    insCall.run('old-session', 1, i, 1000 + i, 'completed', 'deepseek', 'v4', 1, 100, 50, 200, JSON.stringify({ payload: 'X'.repeat(30_000) }))
  }
  for (const [eff, sid] of opts?.holds ?? []) {
    raw.prepare('INSERT INTO request_erasure_holds VALUES (?, ?)').run(eff, sid)
  }
  for (const eff of opts?.done ?? []) {
    raw.prepare('INSERT INTO request_erasure_done VALUES (?)').run(eff)
  }
  if (opts?.leaveWalOpen) return raw
  raw.close()
  return null
}

/** Independently reconciles manifest_bytes, bidirectional blob references (catching intra-session orphans), and stats totals. */
function assertPayloadStatsReconciled(file: string) {
  const raw = new DatabaseSync(file, { readOnly: true })
  try {
    const stats = raw.prepare('SELECT session_id, last_id, total_bytes FROM session_payload_stats ORDER BY session_id').all() as Array<{
      session_id: string, last_id: number, total_bytes: number,
    }>
    const payloadRows = raw.prepare('SELECT id, session_id, config_hash, tools_hash, message_hashes_json, manifest_bytes FROM call_payloads').all() as Array<{
      id: number, session_id: string, config_hash: string, tools_hash: string, message_hashes_json: string, manifest_bytes: number,
    }>
    const blobRows = raw.prepare('SELECT session_id, hash, length(data) AS len FROM session_blobs').all() as Array<{
      session_id: string, hash: string, len: number,
    }>

    const refBySession = new Map<string, Set<string>>()
    const manifestBytesBySession = new Map<string, number>()
    const maxIdBySession = new Map<string, number>()
    for (const row of payloadRows) {
      const actualManifestBytes = Buffer.byteLength(row.config_hash, 'utf8')
        + Buffer.byteLength(row.tools_hash, 'utf8')
        + Buffer.byteLength(row.message_hashes_json, 'utf8')
      assert.equal(row.manifest_bytes, actualManifestBytes, `manifest_bytes exact for payload #${row.id}`)
      let refs = refBySession.get(row.session_id)
      if (!refs) { refs = new Set(); refBySession.set(row.session_id, refs) }
      refs.add(row.config_hash)
      refs.add(row.tools_hash)
      for (const h of JSON.parse(row.message_hashes_json) as string[]) refs.add(h)
      manifestBytesBySession.set(row.session_id, (manifestBytesBySession.get(row.session_id) ?? 0) + actualManifestBytes)
      maxIdBySession.set(row.session_id, Math.max(maxIdBySession.get(row.session_id) ?? 0, row.id))
    }

    const blobsBySession = new Map<string, Set<string>>()
    const blobBytesBySession = new Map<string, number>()
    for (const row of blobRows) {
      let set = blobsBySession.get(row.session_id)
      if (!set) { set = new Set(); blobsBySession.set(row.session_id, set) }
      set.add(row.hash)
      blobBytesBySession.set(row.session_id, (blobBytesBySession.get(row.session_id) ?? 0) + Number(row.len))
    }

    assert.deepEqual(new Set(stats.map(s => s.session_id)), new Set(refBySession.keys()), 'stats sessions match call_payloads sessions')
    assert.deepEqual(new Set(blobsBySession.keys()), new Set(refBySession.keys()), 'blob sessions match call_payloads sessions')
    for (const s of stats) {
      const expectedRefs = refBySession.get(s.session_id) ?? new Set<string>()
      const actualBlobs = blobsBySession.get(s.session_id) ?? new Set<string>()
      assert.deepEqual(actualBlobs, expectedRefs, `exact bidirectional hash set match (no dangling or intra-session orphan blobs) for ${s.session_id}`)
      assert.equal(s.last_id, maxIdBySession.get(s.session_id) ?? 0, `last_id reconciled for ${s.session_id}`)
      assert.equal(
        s.total_bytes,
        (blobBytesBySession.get(s.session_id) ?? 0) + (manifestBytesBySession.get(s.session_id) ?? 0),
        `reconciled payload bytes for ${s.session_id}`,
      )
    }
  } finally {
    raw.close()
  }
}

/** Independently recomputes per-row and aggregate step bytes from actual stored SQL OCTET_LENGTH columns + step_meta.meta. */
function assertStepsBytesReconciled(file: string) {
  const raw = new DatabaseSync(file, { readOnly: true })
  try {
    const tracked = Number((raw.prepare("SELECT value FROM meta WHERE key = 'steps_bytes'").get() as { value: string }).value)
    const rows = raw.prepare(`
      SELECT s.session_id, s.seq, s.bytes,
        OCTET_LENGTH(COALESCE(s.args, '')) + OCTET_LENGTH(COALESCE(s.text, '')) + OCTET_LENGTH(COALESCE(s.result, ''))
          + COALESCE(OCTET_LENGTH(m.meta), 0) AS actual_bytes
      FROM steps s
      LEFT JOIN step_meta m ON m.session_id = s.session_id AND m.seq = s.seq
    `).all() as Array<{ session_id: string, seq: number, bytes: number, actual_bytes: number }>
    let totalActual = 0
    for (const row of rows) {
      assert.equal(row.bytes, row.actual_bytes, `row bytes exact for ${row.session_id}:${row.seq}`)
      totalActual += row.actual_bytes
    }
    assert.equal(tracked, totalActual, 'meta.steps_bytes matches independently recomputed SQL byte sum')
  } finally {
    raw.close()
  }
}

test('legacy v2 reset and fresh staged init: reclaims space, preserves done effects, and refuses unsafe states', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-reset-')

  // 0. Interrupted brand-new init leaves no partial meta-less file at target path so next open succeeds cleanly.
  const freshFailFile = path.join(dir, 'fresh-init.db')
  assert.throws(() => openTraceDb({
    file: freshFailFile,
    _testHooks: { beforeStageCommit: () => { throw new Error('disk full on first init') } },
  }), /disk full on first init/)
  assert.equal(fs.existsSync(freshFailFile), false, 'failed fresh init leaves no broken main file')
  assert.equal(fs.readdirSync(dir).filter(n => n.startsWith('fresh-init.db.v3.')).length, 0)
  const freshOk = openTraceDb({ file: freshFailFile })
  defer(() => freshOk.close())
  assert.equal(freshOk.hasSession('nope'), false)

  // 1. Successful v2 -> v3 staged replacement inherits request_erasure_done, enables incremental auto_vacuum & secure_delete.
  const file = path.join(dir, 'trace.db')
  createLegacyV2Db(file, { done: ['cut-legacy-1', 'cut-legacy-2'] })
  const oldSize = fs.statSync(file).size
  assert.ok(oldSize > 200_000, `expected sizable v2 db, got ${oldSize}`)

  // Default opener MUST refuse legacy v2 without mutating it.
  assert.throws(() => openTraceDb({ file }), /旧版本/)
  assert.equal(fs.statSync(file).size, oldSize)

  const db = openTraceDb({ file, resetLegacy: true })
  defer(() => db.close())
  const newSize = fs.statSync(file).size
  assert.ok(newSize < oldSize / 2, `v3 reset should reclaim legacy space (${oldSize} -> ${newSize})`)

  const check = new DatabaseSync(file, { readOnly: true })
  defer(() => check.close())
  assert.equal((check.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum, 2)
  assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'contract_version'").get() as { value: string }).value, String(CONTRACT_VERSION))
  // Verify physical secure_delete=ON zeroes freed B-tree bytes on disk after durable checkpoint.
  const secretSentinel = 'TOP_SECRET_TRACE_SENTINEL_987654321'
  const secretStep = { seq: 1, at: 5000, kind: 'thought' as const, text: secretSentinel }
  db.recordSteps('s-zero', [secretStep])
  assert.equal(db.eraseSteps('s-zero', [{ seq: 1, digest: traceStepDigest(secretStep) }]), true)
  assert.equal(fs.readFileSync(file).includes(Buffer.from(secretSentinel, 'utf8')), false, 'secure_delete zeroes freed bytes on disk')

  // Inherited `request_erasure_done` keeps replayed legacy erasure idempotent on new v3 requests.
  db.recordCall(makeCall({ sessionId: 's-new' }), makeRequest())
  db.eraseSessionRequests('cut-legacy-1', ['s-new'])
  assert.equal(db.callsOf('s-new').length, 1, 'replayed done effect preserves post-upgrade v3 requests')

  // 2. Active erasure hold in legacy v2 prevents destructive reset.
  const heldFile = path.join(dir, 'held-v2.db')
  createLegacyV2Db(heldFile, { holds: [['cut-pending', 'old-session']] })
  assert.throws(() => openTraceDb({ file: heldFile, resetLegacy: true }), /未完成的隐私擦除/)
  const heldRaw = new DatabaseSync(heldFile, { readOnly: true })
  defer(() => heldRaw.close())
  assert.equal((heldRaw.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c, 15, 'held v2 untouched')

  // 3. Fault injection in staged commit AND before final replace both preserve legacy v2 intact with zero temp leftovers.
  const faultFile1 = path.join(dir, 'fault-stage.db')
  createLegacyV2Db(faultFile1)
  assert.throws(() => openTraceDb({
    file: faultFile1,
    resetLegacy: true,
    _testHooks: { beforeStageCommit: () => { throw new Error('disk full during stage') } },
  }), /disk full during stage/)
  assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('fault-stage.db.v3.')).length, 0)
  const f1Raw = new DatabaseSync(faultFile1, { readOnly: true })
  defer(() => f1Raw.close())
  assert.equal((f1Raw.prepare("SELECT value FROM meta WHERE key = 'contract_version'").get() as { value: string }).value, '2')

  const faultFile2 = path.join(dir, 'fault-replace.db')
  createLegacyV2Db(faultFile2)
  assert.throws(() => openTraceDb({
    file: faultFile2,
    resetLegacy: true,
    _testHooks: { beforeReplace: () => { throw new Error('EPERM on rename') } },
  }), /EPERM on rename/)
  assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('fault-replace.db.v3.')).length, 0)
  const f2Raw = new DatabaseSync(faultFile2, { readOnly: true })
  defer(() => f2Raw.close())
  assert.equal((f2Raw.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c, 15, 'legacy v2 still readable')

  // 4. Contested open reader on legacy v2 prevents reset and preserves original DB.
  const busyFile = path.join(dir, 'busy-v2.db')
  const openHandle = createLegacyV2Db(busyFile, { leaveWalOpen: true })!
  defer(() => openHandle.close())
  openHandle.exec('BEGIN; SELECT COUNT(*) FROM calls;')
  assert.throws(() => openTraceDb({ file: busyFile, resetLegacy: true }), /占用|locked/)
  openHandle.exec('COMMIT;')
  assert.equal((openHandle.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c, 15)

  // 5. Future version, corrupt file, and 0-byte main file with orphaned sidecar are all rejected untouched.
  const futureFile = path.join(dir, 'future.db')
  const futDb = openTraceDb({ file: futureFile })
  futDb.close()
  const futRaw = new DatabaseSync(futureFile)
  futRaw.prepare("UPDATE meta SET value = ? WHERE key = 'contract_version'").run(String(CONTRACT_VERSION + 1))
  futRaw.close()
  assert.throws(() => openTraceDb({ file: futureFile, resetLegacy: true }), /更新的版本/)

  const orphanMain = path.join(dir, 'orphan.db')
  fs.writeFileSync(orphanMain, '')
  fs.writeFileSync(`${orphanMain}-wal`, 'non-empty-wal')
  assert.throws(() => openTraceDb({ file: orphanMain, resetLegacy: true }), /伴生文件/)

  const corruptFile = path.join(dir, 'corrupt.db')
  fs.writeFileSync(corruptFile, 'not a sqlite database at all')
  assert.throws(() => openTraceDb({ file: corruptFile, resetLegacy: true }))
  assert.equal(fs.readFileSync(corruptFile, 'utf8'), 'not a sqlite database at all')
})

test('backendAppPlugins skips viva-trace cleanly when traceDb is unavailable while keeping every other plugin', (t) => {
  const { dir: userData } = scratch(t, 'trace-profile-')
  const root = path.resolve(import.meta.dirname, '..')
  const dshVersion = installedDshVersion(root)
  const full = resolvePlugins({ codeRoot: root, userData, dshVersion, plugins: backendAppPlugins(true) })
  const degraded = resolvePlugins({ codeRoot: root, userData, dshVersion, plugins: backendAppPlugins(false) })
  assert.deepEqual(full.problems, [])
  assert.deepEqual(degraded.problems, [])
  assert.equal(full.plugins.some(p => p.name === 'viva-trace'), true)
  assert.equal(degraded.plugins.some(p => p.name === 'viva-trace'), false)
  assert.equal(degraded.plugins.length, APP_PLUGINS.length - 1)
  assert.equal(CONTRACTS.trace, CONTRACT_VERSION)
})

test('CAS queries drive from json_each via PRIMARY KEY lookup and eviction uses last_id index', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-plan-')
  const file = path.join(dir, 'plan.db')
  const db = openTraceDb({ file })
  defer(() => db.close())

  const raw = new DatabaseSync(file, { readOnly: true })
  defer(() => raw.close())
  const plans = [
    raw.prepare('EXPLAIN QUERY PLAN SELECT b.hash, length(b.data) AS len FROM json_each(?) AS j CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value').all('["a"]', 's1'),
    raw.prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM json_each(?) AS j CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value').all('["a"]', 's1'),
    raw.prepare('EXPLAIN QUERY PLAN SELECT b.hash, b.data FROM json_each(?) AS j CROSS JOIN session_blobs b ON b.session_id = ? AND b.hash = j.value').all('["a"]', 's1'),
  ]
  for (const plan of plans) {
    const details = (plan as Array<{ detail: string }>).map(r => r.detail)
    assert.match(details[0] ?? '', /SCAN j VIRTUAL TABLE INDEX/, 'json_each drives outer loop')
    assert.match(details[1] ?? '', /SEARCH b USING PRIMARY KEY \(session_id=\? AND hash=\?\)/, 'session_blobs uses exact PK lookup')
  }
  const evictPlan = (raw.prepare('EXPLAIN QUERY PLAN SELECT session_id, total_bytes FROM session_payload_stats WHERE session_id != ? ORDER BY last_id ASC LIMIT 1').all('s1') as Array<{ detail: string }>)
    .map(r => r.detail).join(' | ')
  assert.match(evictPlan, /USING INDEX session_payload_stats_last_id/, 'multi-session eviction uses last_id index without temp B-tree sort')
})

test('session-scoped CAS deduplicates frozen refs, exact raw_chars/emoji/multi-MB UTF-8 roundtrips, and concurrent blob loss recovers', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-cas-')
  const file = path.join(dir, 'trace.db')
  let onBeforeWriteTx: (() => void) | null = null
  const db = openTraceDb({
    file,
    _testHooks: { beforeCallWriteTx: () => onBeforeWriteTx?.() },
  })
  defer(() => db.close())

  const frozenConfig = Object.freeze({ provider: 'deepseek', model: 'deepseek-v4', temperature: 0 })
  const frozenTools = Object.freeze(Array.from({ length: 20 }, (_, i) => Object.freeze({
    name: `tool_${i}`, description: '描述信息 '.repeat(40), input_schema: Object.freeze({ type: 'object' }),
  })))
  const history: unknown[] = [
    Object.freeze({ role: 'system', content: '系统提示词\n"引用" 😀🚀' }),
  ]

  for (let step = 1; step <= 25; step += 1) {
    history.push(Object.freeze({ role: 'user', content: `第 ${step} 轮问题 😀 "quoted" \\path\\file` }))
    history.push(Object.freeze({ role: 'assistant', content: `第 ${step} 轮回答：${'内容'.repeat(200)}` }))
    assert.equal(db.recordCall(
      makeCall({ sessionId: 's-cas', turn: 1, step, at: 1000 + step }),
      { provider: 'deepseek', model: 'deepseek-v4', config: frozenConfig, messages: [...history], tools: frozenTools },
      { immutableRefs: true },
    ), true)
  }

  const raw = new DatabaseSync(file, { readOnly: true })
  defer(() => raw.close())
  assert.equal(Number((raw.prepare('SELECT COUNT(*) AS c FROM session_blobs WHERE session_id = ?').get('s-cas') as { c: number }).c), 53)

  const detail = db.callOf('s-cas', 1, 25)
  assert.ok(detail?.request)
  const fullJson = JSON.stringify(detail.request)
  const sqliteLen = Number((raw.prepare('SELECT LENGTH(?) AS len').get(fullJson) as { len: number }).len)
  const storedChars = Number((raw.prepare('SELECT raw_chars FROM call_payloads WHERE session_id = ? AND turn = 1 AND step = 25').get('s-cas') as { raw_chars: number }).raw_chars)
  assert.equal(storedChars, sqliteLen)
  assert.equal(codePointLength(fullJson), sqliteLen)

  assert.ok(db.callOfBounded('s-cas', 1, 25, sqliteLen)?.request, 'exact maxChars boundary succeeds')
  assert.equal(db.callOfBounded('s-cas', 1, 25, sqliteLen - 1)?.request, null, 'maxChars - 1 skips decompression')

  // Concurrent CAS blob disappearance between lock-free check and BEGIN IMMEDIATE re-compresses & restores cleanly.
  const conn2 = new DatabaseSync(file)
  defer(() => conn2.close())
  onBeforeWriteTx = () => {
    onBeforeWriteTx = null
    // Delete a blob referenced by step 25 right before step 26 enters BEGIN IMMEDIATE.
    const row = conn2.prepare('SELECT config_hash FROM call_payloads WHERE session_id = ? AND turn = 1 AND step = 25').get('s-cas') as { config_hash: string }
    conn2.prepare('DELETE FROM session_blobs WHERE session_id = ? AND hash = ?').run('s-cas', row.config_hash)
  }
  assert.equal(db.recordCall(
    makeCall({ sessionId: 's-cas', turn: 1, step: 26, at: 1026 }),
    { provider: 'deepseek', model: 'deepseek-v4', config: frozenConfig, messages: [...history], tools: frozenTools },
    { immutableRefs: true },
  ), true)
  const detail26 = db.callOf('s-cas', 1, 26)
  assert.ok(detail26?.request, 're-checked and restored blob makes detail readable')
  assert.deepEqual(detail26.request.config, frozenConfig)
  // Reconcile stats after test manually deleted a blob behind store's back (re-trigger manifest update to verify clean state).
  assert.equal(db.recordCall(
    makeCall({ sessionId: 's-cas', turn: 1, step: 26, at: 1027, attempts: 2 }),
    { provider: 'deepseek', model: 'deepseek-v4', config: frozenConfig, messages: [...history], tools: frozenTools },
    { immutableRefs: true },
  ), true)
  assertPayloadStatsReconciled(file)

  // Astral emoji (1,000,001 code points > 2M UTF-16 units) stays intact under 2M code-point cap.
  const emojiText = '😀'.repeat(1_000_001)
  db.recordCall(makeCall({ sessionId: 's-emoji' }), makeRequest({ messages: [{ role: 'user', content: emojiText }], tools: [] }))
  const emojiDetail = db.callOf('s-emoji', 1, 1)
  assert.equal((emojiDetail?.request?.messages[0] as { content: string }).content, emojiText)

  // Multi-byte Chinese message (~5.7M chars -> ~17.1 MiB UTF-8 > 16 MiB) roundtrips cleanly within 8M-char budget.
  const bigHan = '汉'.repeat(1_900_000)
  db.recordCall(makeCall({ sessionId: 's-han' }), makeRequest({
    messages: [{ role: 'user', content: { a: bigHan, b: bigHan, c: bigHan } }],
    tools: [],
  }))
  const hanBounded = db.callOfBounded('s-han', 1, 1)
  assert.ok(hanBounded?.request, '17.1 MiB UTF-8 message under 8M-char budget decompresses cleanly')
  assert.equal((hanBounded.request.messages[0] as { content: { a: string } }).content.a.length, 1_900_000)
  assertPayloadStatsReconciled(file)
})

test('standalone admission, same-key retry downgrade, 90-100% hysteresis preservation, multi-session & single-session eviction, and rollback stay reconciled', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-budget-')
  const probeFile = path.join(dir, 'probe.db')
  const probeDb = openTraceDb({ file: probeFile })
  const sharedMsg = { role: 'user', content: makeChunk(1, 2000) }
  const extraMsg = { role: 'user', content: makeChunk(2, 1200) }
  probeDb.recordCall(makeCall({ sessionId: 'p1' }), makeRequest({ messages: [sharedMsg] }))
  probeDb.recordCall(makeCall({ sessionId: 'p2' }), makeRequest({ messages: [sharedMsg, extraMsg] }))
  const probeRaw = new DatabaseSync(probeFile, { readOnly: true })
  const sharedSize = Number((probeRaw.prepare('SELECT total_bytes FROM session_payload_stats WHERE session_id = ?').get('p1') as { total_bytes: number }).total_bytes)
  const combinedStandaloneSize = Number((probeRaw.prepare('SELECT total_bytes FROM session_payload_stats WHERE session_id = ?').get('p2') as { total_bytes: number }).total_bytes)
  probeRaw.close()
  probeDb.close()

  // 1. Standalone admission + same-key over-budget retry cleanup.
  const exactBudget = combinedStandaloneSize - 10
  assert.ok(exactBudget > sharedSize + 300 && exactBudget < combinedStandaloneSize)
  const file3 = path.join(dir, 'standalone-exact.db')
  const db3 = openTraceDb({ file: file3, maxPayloadBytes: exactBudget })
  defer(() => db3.close())
  db3.recordCall(makeCall({ sessionId: 's-a', step: 1, attempts: 1 }), makeRequest({ messages: [sharedMsg] }))
  db3.recordCall(makeCall({ sessionId: 's-b', step: 1, attempts: 1 }), makeRequest({ messages: [{ role: 'user', content: 'tiny' }], tools: [] }))
  assert.ok(db3.callOf('s-b', 1, 1)?.request, 's-b payload present before over-budget retry')

  db3.recordCall(makeCall({ sessionId: 's-a', step: 1, attempts: 2 }), makeRequest({ messages: [sharedMsg, extraMsg] }))
  assert.equal((db3.callOf('s-b', 1, 1)?.request?.messages[0] as { content: string }).content, 'tiny', 'other session payload preserved')
  const retryDetail = db3.callOf('s-a', 1, 1)
  assert.equal(retryDetail?.call.attempts, 2)
  assert.equal(retryDetail?.request, null, 'same-key over-budget retry clears stale prior attempt payload')
  assertPayloadStatsReconciled(file3)

  // 2. Sole valid call strictly in the 90%–100% hysteresis band survives single-session eviction intact.
  const bandBudget = Math.floor(sharedSize / 0.95)
  assert.ok(sharedSize > Math.floor(bandBudget * 0.9) && sharedSize <= bandBudget)
  const bandFile = path.join(dir, 'band.db')
  const bandDb = openTraceDb({ file: bandFile, maxPayloadBytes: bandBudget })
  defer(() => bandDb.close())
  bandDb.recordCall(makeCall({ sessionId: 's-band', turn: 1, step: 1 }), makeRequest({ messages: [{ role: 'user', content: makeChunk(55, 600) }] }))
  bandDb.recordCall(makeCall({ sessionId: 's-band', turn: 2, step: 1 }), makeRequest({ messages: [sharedMsg] }))
  const surviving = bandDb.callOf('s-band', 2, 1)
  assert.ok(surviving?.request, 'sole valid call in 90%-100% budget band survives eviction')
  assert.equal((surviving.request.messages[0] as { content: string }).content, sharedMsg.content)
  assertPayloadStatsReconciled(bandFile)

  // 3. Multi-session eviction + single-session halving + retry replacement + transaction rollback reconciliation.
  const file4 = path.join(dir, 'evict.db')
  const db4 = openTraceDb({ file: file4, maxPayloadBytes: 6000, maxCalls: 8 })
  defer(() => db4.close())
  for (let s = 1; s <= 5; s += 1) {
    db4.recordCall(
      makeCall({ sessionId: `sess-${s}`, turn: 1, step: 1, at: 1000 + s }),
      makeRequest({ messages: [{ role: 'user', content: makeChunk(100 + s, 2200) }], tools: [] }),
    )
  }
  assert.equal(db4.callsOf('sess-1').length, 1, 'evicted session retains calls summary')
  assert.equal(db4.callOf('sess-1', 1, 1)?.request, null, 'evicted session payload dropped')
  assert.ok(db4.callOf('sess-5', 1, 1)?.request, 'active session payload retained')
  assertPayloadStatsReconciled(file4)

  for (let step = 2; step <= 6; step += 1) {
    db4.recordCall(
      makeCall({ sessionId: 'sess-5', turn: step, step: 1, at: 2000 + step }),
      makeRequest({ messages: [{ role: 'user', content: makeChunk(200 + step, 2000) }], tools: [] }),
    )
  }
  assert.ok(db4.callOf('sess-5', 6, 1)?.request, 'latest valid call within budget survives halving')
  const raw4 = new DatabaseSync(file4, { readOnly: true })
  defer(() => raw4.close())
  assert.ok(Number((raw4.prepare('SELECT COALESCE(SUM(total_bytes), 0) AS total FROM session_payload_stats').get() as { total: number }).total) <= 6000)
  assertPayloadStatsReconciled(file4)

  // Retry replacing manifest GCs old unreferenced blobs cleanly; mid-transaction failure rolls back completely.
  db4.recordCall(
    makeCall({ sessionId: 'sess-5', turn: 6, step: 1, attempts: 2, at: 2099 }),
    makeRequest({ messages: [{ role: 'user', content: makeChunk(999, 1500) }], tools: [] }),
  )
  assert.equal(db4.callOf('sess-5', 6, 1)?.call.attempts, 2)
  assertPayloadStatsReconciled(file4)

  const faultConn = new DatabaseSync(file4)
  defer(() => faultConn.close())
  faultConn.exec(`CREATE TRIGGER abort_payload_update BEFORE UPDATE ON call_payloads BEGIN SELECT RAISE(ABORT, 'injected tx failure'); END`)
  assert.throws(() => db4.recordCall(
    makeCall({ sessionId: 'sess-5', turn: 6, step: 1, attempts: 3, at: 2100 }),
    makeRequest({ messages: [{ role: 'user', content: makeChunk(888, 1400) }], tools: [] }),
  ), /injected tx failure/)
  faultConn.exec('DROP TRIGGER abort_payload_update')
  assert.equal(db4.callOf('sess-5', 6, 1)?.call.attempts, 2, 'rolled-back retry keeps previous attempts and payload')
  assert.ok(db4.callOf('sess-5', 6, 1)?.request)
  assertPayloadStatsReconciled(file4)
})

test('steps bound args/result without multi-MB thrash, strip Unicode-escaped base64, preserve step_meta & raw_digest, advance past 0-byte rows, and vacuum disk', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-steps-')
  const file = path.join(dir, 'steps.db')
  const db = openTraceDb({ file, maxStepBytes: 90_000 })
  defer(() => db.close())

  // 1. Huge 8 MiB result does not waste multi-MB full JSON.stringify passes.
  const nativeStringify = JSON.stringify
  const serializedSizes: number[] = []
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const out = nativeStringify(...args)
    if (typeof out === 'string') serializedSizes.push(Buffer.byteLength(out, 'utf8'))
    return out
  }) as typeof JSON.stringify
  try {
    const res = encodeStepResult({ content: Array.from({ length: 128 }, () => ({ text: 'a'.repeat(65_536) })) })
    assert.ok(res.bytes <= MAX_STEP_FIELD_BYTES)
    assert.ok(serializedSizes.every(s => s < 256 * 1024), `avoided multi-MB serialization passes, saw ${JSON.stringify(serializedSizes)}`)
  } finally {
    JSON.stringify = nativeStringify
  }

  const resZeros = encodeStepResult({ content: Array.from({ length: 8_000 }, () => 0) })
  assert.ok(resZeros.bytes <= MAX_STEP_FIELD_BYTES)
  assert.equal((JSON.parse(resZeros.json) as { content: number[] }).content.length, 8_000, 'in-budget small-number array is never falsely clamped')

  // 2. Unicode-escaped `"\\u0064ata"` inline base64 is sanitized identically across live JSON string & object paths.
  const escapedRaw = `{"type":"image","\\u0064ata":"${'B'.repeat(400)}"}`
  const encEsc = encodeStepArgs(escapedRaw)
  assert.equal(encEsc.modified, true)
  assert.equal((JSON.parse(encEsc.json) as { data?: string, omittedChars?: number }).data, undefined)
  assert.equal((JSON.parse(encEsc.json) as { omittedChars?: number }).omittedChars, 400)

  // 3. Huge write args + inline base64 -> bounded <= 64 KiB while raw_digest matches identically for live & replay.
  const hugeArgs = { file_path: 'src/big.ts', content: 'A'.repeat(180_000), image: { type: 'image', data: 'B'.repeat(40_000) } }
  const rawStep = { seq: 1, at: 1000, kind: 'tool' as const, callId: 'c1', name: 'write', args: hugeArgs, status: 'completed' }
  const expectedRawDigest = traceStepDigest(rawStep)
  db.applyLiveBatch([{
    kind: 'call', sessionId: 's-live', seq: 1, at: 1000, callId: 'c1', name: 'write',
    rawArgs: JSON.stringify(hugeArgs), status: 'completed',
  }])
  db.recordSteps('s-replay', [rawStep])

  const raw = new DatabaseSync(file, { readOnly: true })
  defer(() => raw.close())
  const liveRow = raw.prepare('SELECT args, raw_digest FROM steps WHERE session_id = ? AND seq = 1').get('s-live') as { args: string, raw_digest: string }
  const replayRow = raw.prepare('SELECT args, raw_digest FROM steps WHERE session_id = ? AND seq = 1').get('s-replay') as { args: string, raw_digest: string }
  assert.ok(Buffer.byteLength(liveRow.args, 'utf8') <= MAX_STEP_FIELD_BYTES)
  assert.equal(liveRow.raw_digest, expectedRawDigest)
  assert.equal(replayRow.raw_digest, expectedRawDigest)
  assert.equal((JSON.parse(liveRow.args) as { file_path: string }).file_path, 'src/big.ts')

  assert.equal(db.eraseSteps('s-live', [{ seq: 1, digest: expectedRawDigest }]), true)
  assert.deepEqual(db.stepsOf('s-live'), [])
  assertStepsBytesReconciled(file)

  // 4. apply_patch >100 KB result preserves full modified file list in step_meta AND bounds result <= 64 KiB.
  const patchText = `Success. Updated the following files:\nM /repo/src/first.ts\nM /repo/src/last.ts\n${'D'.repeat(120_000)}`
  db.recordSteps('s-patch', [{
    seq: 1, at: 2000, kind: 'tool', callId: 'cp', name: 'apply_patch', args: {}, status: 'completed',
    result: { content: [{ type: 'text', text: patchText }], meta: { big: 'Z'.repeat(100_000) } },
  }])
  const patchResultRow = raw.prepare('SELECT result FROM steps WHERE session_id = ? AND seq = 1').get('s-patch') as { result: string }
  assert.ok(Buffer.byteLength(patchResultRow.result, 'utf8') <= MAX_STEP_FIELD_BYTES)
  const patchMeta = raw.prepare('SELECT meta FROM step_meta WHERE session_id = ? AND seq = 1').get('s-patch') as { meta: string }
  assert.deepEqual((JSON.parse(patchMeta.meta) as { files: string[] }).files, ['/repo/src/first.ts', '/repo/src/last.ts'])

  // 5. Pure settle growing a small in_progress step triggers byte prune and stays independently reconciled.
  db.applyLiveBatch([
    { kind: 'call', sessionId: 's-grow', seq: 1, at: 3000, callId: 'g1', name: 'read', rawArgs: '{"file_path":"a.ts"}', status: 'in_progress' },
    { kind: 'call', sessionId: 's-grow', seq: 2, at: 3001, callId: 'g2', name: 'read', rawArgs: '{"file_path":"b.ts"}', status: 'in_progress' },
  ])
  db.applyLiveBatch([
    { kind: 'settle', sessionId: 's-grow', seq: 1, name: 'read', callMeta: '', status: 'completed', result: { content: 'R'.repeat(55_000) } },
    { kind: 'settle', sessionId: 's-grow', seq: 2, name: 'read', callMeta: '', status: 'completed', result: { content: 'S'.repeat(55_000) } },
  ])
  assert.ok(Number((raw.prepare("SELECT value FROM meta WHERE key = 'steps_bytes'").get() as { value: string }).value) <= 90_000)
  assertStepsBytesReconciled(file)

  // 6. Leading 0-byte thoughts cannot stall byte pruning, and exact 500-row table preserves the sole valid final row.
  const zeroFile = path.join(dir, 'zero-prefix.db')
  const zeroDb = openTraceDb({ file: zeroFile, maxStepBytes: 1024 })
  defer(() => zeroDb.close())
  zeroDb.recordSteps('s-zero-prefix', [
    ...Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, at: 1000 + i, kind: 'thought' as const, text: '' })),
    { seq: 501, at: 2000, kind: 'thought', text: 'x'.repeat(1500) },
  ])
  const zRaw = new DatabaseSync(zeroFile, { readOnly: true })
  defer(() => zRaw.close())
  assert.ok(Number((zRaw.prepare("SELECT value FROM meta WHERE key = 'steps_bytes'").get() as { value: string }).value) <= 1024)
  assertStepsBytesReconciled(zeroFile)

  const exact500File = path.join(dir, 'exact-500.db')
  const exact500Db = openTraceDb({ file: exact500File, maxStepBytes: 1024 })
  defer(() => exact500Db.close())
  exact500Db.recordSteps('s-500', [
    ...Array.from({ length: 499 }, (_, i) => ({ seq: i + 1, at: 1000 + i, kind: 'thought' as const, text: 'a' })),
    { seq: 500, at: 2000, kind: 'thought', text: 'b'.repeat(980) },
  ])
  assert.equal(exact500Db.stepsOf('s-500').length, 1, 'exact 500-row boundary preserves sole valid 980-byte step')
  assertStepsBytesReconciled(exact500File)

  // 7. incremental_vacuum shrinks the on-disk .db file AND maintenance failure after commit never fails applyLiveBatch.
  const vacFile = path.join(dir, 'vac.db')
  const vacDb = openTraceDb({ file: vacFile, maxStepBytes: 2 * 1024 * 1024 })
  for (let i = 1; i <= 40; i += 1) {
    vacDb.recordSteps('s-vac', [{ seq: i, at: 1000 + i, kind: 'tool', callId: `v-${i}`, name: 'read', args: { file_path: 'x' }, status: 'completed', result: { content: 'Q'.repeat(40_000) } }])
  }
  const ckptConn = new DatabaseSync(vacFile)
  defer(() => ckptConn.close())
  ckptConn.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const peakSize = fs.statSync(vacFile).size
  vacDb.close()

  // First test: maintenance throws inside maybeIncrementalVacuum -> committed batch still succeeds with zero error.
  let vacuumAttempts = 0
  const busyMaintDb = openTraceDb({
    file: vacFile,
    maxStepBytes: 60_000,
    _testHooks: {
      onIncrementalVacuumAttempt: () => {
        vacuumAttempts += 1
        if (vacuumAttempts === 1) throw new Error('simulated SQLITE_BUSY during post-commit vacuum')
      },
    },
  })
  defer(() => busyMaintDb.close())
  busyMaintDb.applyLiveBatch([{
    kind: 'call', sessionId: 's-vac', seq: 41, at: 2000, callId: 'v-41', name: 'read',
    rawArgs: '{"file_path":"y"}', status: 'completed', result: { content: 'T'.repeat(20_000) },
  }])
  assert.equal(vacuumAttempts, 1, 'maintenance actually ran and swallowed the busy error')
  assert.ok(busyMaintDb.stepsOf('s-vac').some(s => s.seq === 41), 'committed batch preserved despite post-commit vacuum error')

  // Second tick runs vacuum cleanly and shrinks on-disk file size.
  busyMaintDb.applyLiveBatch([{
    kind: 'call', sessionId: 's-vac', seq: 42, at: 2001, callId: 'v-42', name: 'read',
    rawArgs: '{"file_path":"z"}', status: 'completed', result: { content: 'U'.repeat(50_000) },
  }])
  assert.ok(vacuumAttempts >= 2)
  ckptConn.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const shrunkSize = fs.statSync(vacFile).size
  assert.ok(shrunkSize < peakSize, `incremental_vacuum shrank db file (${peakSize} -> ${shrunkSize})`)
  assertStepsBytesReconciled(vacFile)
})

test('dual-connection privacy erasure fences late writes, enforces all 3 INSERT triggers directly, and requires cold checkpoint', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-erasure-')
  const file = path.join(dir, 'erasure.db')
  const writer = openTraceDb({ file })
  const eraser = openTraceDb({ file })
  defer(() => writer.close())
  defer(() => eraser.close())

  writer.recordCall(makeCall({ sessionId: 's-priv', step: 1 }), makeRequest())
  eraser.eraseSessionRequests('cut-1', ['s-priv'])

  assert.equal(writer.recordCall(makeCall({ sessionId: 's-priv', step: 2 }), makeRequest()), false)
  assert.equal(writer.recordCall(makeCall({ sessionId: 's-priv', step: 1, status: 'completed' })), false)

  // Verify all 3 BEFORE INSERT triggers independently via direct SQL inserts bypassing recordCall's pre-check.
  const direct = new DatabaseSync(file)
  defer(() => direct.close())
  const r1 = direct.prepare("INSERT INTO calls VALUES ('s-priv', 1, 9, 1000, 'running', 'd', 'm', 1, NULL, NULL, NULL)").run()
  const r2 = direct.prepare("INSERT INTO call_payloads (session_id, turn, step, config_hash, tools_hash, message_hashes_json, raw_chars, manifest_bytes) VALUES ('s-priv', 1, 9, 'a', 'b', '[]', 10, 4)").run()
  const r3 = direct.prepare("INSERT INTO session_blobs (session_id, hash, data) VALUES ('s-priv', 'h1', X'0102')").run()
  assert.equal(r1.changes, 0, 'hold_erased_request trigger blocks direct calls INSERT')
  assert.equal(r2.changes, 0, 'hold_erased_payload trigger blocks direct call_payloads INSERT')
  assert.equal(r3.changes, 0, 'hold_erased_blob trigger blocks direct session_blobs INSERT')
  assertPayloadStatsReconciled(file)

  // Reader holding open snapshot blocks durable checkpoint and keeps hold active.
  writer.recordCall(makeCall({ sessionId: 's-busy', step: 1 }), makeRequest())
  const blocker = new DatabaseSync(file, { readOnly: true })
  defer(() => blocker.close())
  blocker.exec('BEGIN; SELECT COUNT(*) FROM calls;')
  assert.throws(() => eraser.eraseSessionRequests('cut-busy', ['s-busy'], true), /durable checkpoint/)
  blocker.exec('COMMIT;')
  assert.equal(writer.recordCall(makeCall({ sessionId: 's-busy', step: 2 }), makeRequest()), false)

  eraser.eraseSessionRequests('cut-busy', ['s-busy'], true)
  assert.equal(writer.recordCall(makeCall({ sessionId: 's-busy', turn: 2, step: 1 }), makeRequest()), true)
  assertPayloadStatsReconciled(file)
})

test('sideEffectStepsOf matches sideEffectsOf(stepsOf) including duplicate JSON keys, multi-session order, >8 items, and 120-char command truncation', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-se-')
  const db = openTraceDb({ file: path.join(dir, 'se.db') })
  defer(() => db.close())

  const longCmd = `echo "${'中'.repeat(130)}"`
  db.recordSteps('s-1', [
    { seq: 1, at: 100, kind: 'thought', text: 'think' },
    { seq: 2, at: 150, kind: 'tool', callId: 'c1', name: 'write', args: { file_path: '/a.ts', content: 'big'.repeat(5000) }, status: 'completed' },
    { seq: 3, at: 200, kind: 'tool', callId: 'c2', name: 'edit', args: { file_path: '/a.ts' }, status: '' },
    { seq: 4, at: 210, kind: 'tool', callId: 'c3', name: 'write', args: { file_path: '/fail.ts' }, status: 'failed' },
    { seq: 5, at: 220, kind: 'tool', callId: 'c4', name: 'bash', args: { command: longCmd }, status: 'in_progress' },
    { seq: 6, at: 230, kind: 'tool', callId: 'c5', name: 'bash', args: { command: 'cancelled cmd' }, status: 'cancelled' },
  ])
  // Duplicate JSON key (including Unicode-escaped key) via live string path must match JSON.parse last-value semantics in SQL json_extract too.
  db.applyLiveBatch([
    {
      kind: 'call', sessionId: 's-1', seq: 7, at: 240, callId: 'c6', name: 'write',
      rawArgs: '{"file_path":"/first.ts","file_path":"/last.ts"}', status: 'completed',
    },
    {
      kind: 'call', sessionId: 's-1', seq: 8, at: 241, callId: 'c7', name: 'write',
      rawArgs: '{"file_path":"/esc-first.ts","file_\\u0070ath":"/esc-last.ts"}', status: 'completed',
    },
  ])
  db.recordSteps('s-2', Array.from({ length: 10 }, (_, i) => ({
    seq: i + 1, at: 180 + i, kind: 'tool' as const, callId: `w-${i}`, name: i % 2 === 0 ? 'write' : 'bash',
    args: i % 2 === 0 ? { file_path: `/f-${i}.ts` } : { command: `cmd-${i}` },
    status: i === 3 ? 'weird-status' : 'completed',
  })))

  const sessions = ['s-1', 's-2']
  const since = 140
  const viaFull = sideEffectsOf(sessions.flatMap(s => db.stepsOf(s)), since)
  const viaNarrow = sideEffectsOf(sessions.flatMap(s => db.sideEffectStepsOf(s, since)), since)
  assert.deepEqual(viaNarrow, viaFull)
  assert.equal(viaNarrow.files[0]?.path, '/a.ts')
  assert.equal(viaNarrow.files[0]?.times, 2)
  assert.equal(viaNarrow.files[1]?.path, '/last.ts')
  assert.equal(viaNarrow.commands[0]?.length, 121)
})

test('maxCalls batch prune cascades call_payloads & blob GC with full bidirectional reconciliation', (t) => {
  const { dir, defer } = scratch(t, 'trace-v3-cascade-')
  const file = path.join(dir, 'cascade.db')
  const db = openTraceDb({ file, maxCalls: 20, maxPayloadBytes: 10 * 1024 * 1024 })
  defer(() => db.close())

  for (let i = 1; i <= 75; i += 1) {
    const sid = i <= 40 ? 's-old' : 's-recent'
    db.recordCall(
      makeCall({ sessionId: sid, turn: 1, step: i, at: 1000 + i }),
      makeRequest({ messages: [{ role: 'user', content: `call-${i}-${'m'.repeat(300)}` }], tools: [] }),
    )
  }
  const raw = new DatabaseSync(file, { readOnly: true })
  defer(() => raw.close())
  const remainingCalls = Number((raw.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c)
  assert.ok(remainingCalls <= 20 + 64, `expected calls pruned near 20, got ${remainingCalls}`)
  assert.equal(db.callsOf('s-old').length, 0)
  assert.equal(Number((raw.prepare('SELECT COUNT(*) AS c FROM session_blobs WHERE session_id = ?').get('s-old') as { c: number }).c), 0)
  assertPayloadStatsReconciled(file)
})
