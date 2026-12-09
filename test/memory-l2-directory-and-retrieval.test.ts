import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { DAILY_MEMORY_DEFAULTS } from '../src/memory/contracts/memory-daily-defaults.ts'
import { createMemoryDocumentEvidence, createMemoryDocumentReadPolicy } from '../src/memory/core/memory-document-read-policy.ts'
import { createMemoryFileRetrieval } from '../src/memory/core/memory-file-retrieval.ts'
import { buildMemoryRules } from '../src/memory/core/memory-context.ts'
import { parseMemoryMarkdown } from '../src/memory/core/memory-markdown.ts'
import { DREAM_PROFILE_SYSTEM } from '../src/memory/core/memory-dream-prompts.ts'
import {
  formatMemoryDirectoryL2,
  MAX_DIRECTORY_BUCKET_SCAN,
  MAX_DIRECTORY_DAILY_ITEMS,
  MAX_DIRECTORY_L2_CHARS,
  MAX_PROFILE_L2_CHARS,
  RECENT_DAILY_WINDOW_MS,
  RESIDENT_PROFILE_PATH,
  userWorkspaceId,
} from '../src/memory/core/resident-profile.ts'
import { openMemoryDocuments } from '../src/memory/node/memory-document-store.ts'
import { openMemoryFileIndex } from '../src/memory/node/memory-file-index.ts'
import { openMemoryNotes } from '../src/memory/node/memory-note-store.ts'
import { memoryHash, openMemoryStore } from '../src/memory/node/memory-store.ts'
import { createMemoryRuntime, openMemoryRuntimeResources } from '../src/memory/node/runtime.ts'
import { memorySourceToken, memorySourceWorkspace } from '../src/memory/node/source-identity.ts'
import { SUBAGENT_TOOLS } from '../src/shared/subagent-tools.ts'
import { scratch } from './fixtures/scratch.js'

function makeSource(store: ReturnType<typeof openMemoryStore>, {
  text,
  session = 's1',
  at = Date.now(),
  project = null as { kind: 'project', id: string } | null,
}: {
  text: string
  session?: string
  at?: number
  project?: { kind: 'project', id: string } | null
}) {
  const id = randomUUID()
  const scope = project ?? { kind: 'user' as const }
  store.insertSource({
    id,
    operation: id,
    version: 1,
    conversation: session,
    session,
    scope,
    context: scope,
    project,
    author: 'user',
    text,
    hash: memoryHash(text),
    length: text.length,
    question: null,
    requestId: null,
    questionId: null,
    at,
    timezone: 'UTC',
    outcome: 'received',
  })
  return store.readSource(id)!
}

test('materialAllowed checks prose once per file and readBatch caches verified views per store revision', async t => {
  const { dir, defer } = scratch(t, 'mem-read-policy-perf-')
  const store = openMemoryStore(path.join(dir, 'memory.db'))
  defer(() => store.close())
  const resources = openMemoryRuntimeResources({ store })
  defer(() => resources.effects.close())
  const readable = (id: string) => Boolean(store.readSource(id)?.text)
  const notes = openMemoryNotes(store, readable)
  const documents = openMemoryDocuments({
    db: store.db,
    root: store.fileRoot,
    source: id => {
      const s = store.readSource(id)
      return s?.text ? { text: s.text, workspace: memorySourceWorkspace(s), token: memorySourceToken(s) } : undefined
    },
  })

  const sources = Array.from({ length: 30 }, (_, i) => makeSource(store, { text: `会议纪要条目 ${i}` }))
  const userWs = userWorkspaceId(memoryHash)
  const markdown = `---\nname: 季度规划\ndescription: 30 条来源汇总\n---\n\n${sources.map(s => `- ${s.text}`).join('\n')}\n`
  documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/wiki/quarterly.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown,
    sources: sources.map(s => ({ id: s.id, token: memorySourceToken(s) })),
    reads: [],
  })

  const checkedTexts: string[] = []
  let registeredPathCalls = 0
  const wrappedDocs = {
    ...documents,
    registeredPaths(ws: string) {
      registeredPathCalls++
      return documents.registeredPaths!(ws)
    },
  }
  const evidence = createMemoryDocumentEvidence({
    notes,
    documents: wrappedDocs,
    hash: memoryHash,
    source: id => store.readSource(id) ?? undefined,
    readable,
    allowsText: text => {
      checkedTexts.push(text)
      return true
    },
    proseIndependentOfSource: true,
  })
  const policy = createMemoryDocumentReadPolicy({
    notes,
    documents: wrappedDocs,
    hash: memoryHash,
    ...evidence,
    reference: id => ({ namespace: 'canonical', sourceId: id, revision: 1 }),
    readPhysicalFile: resources.readPhysicalFile,
    revision: store.revision,
  })

  const batch = policy.readBatch()!
  await batch.load([{ workspace: userWs, path: 'digest/wiki/quarterly.md' }])
  const first = batch.readObservation(userWs, 'digest/wiki/quarterly.md')
  assert.ok(first)
  // 1 scan of the document prose + 30 unique source texts = 31 (NOT 30 prose scans + 30 source scans = 60!).
  assert.equal(checkedTexts.length, 31, `expected 1 prose scan + 30 source scans, got ${checkedTexts.length}`)
  assert.equal(registeredPathCalls, 1)

  // Repeated read within the same revision hits the batch view cache (0 extra scans, 0 extra SQL path lookups).
  checkedTexts.length = 0
  registeredPathCalls = 0
  const second = batch.read(userWs, 'digest/wiki/quarterly.md')
  assert.strictEqual(second, first)
  assert.equal(checkedTexts.length, 0)
  assert.equal(registeredPathCalls, 0)

  // Advancing store.revision() invalidates the derived batch cache immediately.
  store.nextRevision()
  const third = batch.read(userWs, 'digest/wiki/quarterly.md')
  assert.ok(third)
  assert.equal(checkedTexts.length, 31)
  assert.equal(registeredPathCalls, 1)

  // Without explicit proseIndependentOfSource, callbacks (even with rest args, length === 0) retain per-source prose checks.
  let deniedCalls = 0
  const sourceAwareEvidence = createMemoryDocumentEvidence({
    notes,
    documents: wrappedDocs,
    hash: memoryHash,
    source: id => store.readSource(id) ?? undefined,
    readable,
    allowsText: (...args) => {
      deniedCalls++
      return args[1]?.id !== sources[1]!.id
    },
  })
  const docSnap = documents.read(userWs, 'digest/wiki/quarterly.md')!
  assert.equal(sourceAwareEvidence.materialAllowed(docSnap.markdown, docSnap.sources), false,
    'callback without proseIndependentOfSource must still run per-source checks and enforce source-specific denial')
  assert.ok(deniedCalls >= 2)
})

test('active recall over >32 vectorized multi-source digests stays fast with zero false candidate-limit', async t => {
  const { dir, defer } = scratch(t, 'mem-vector-no-false-limit-')
  const store = openMemoryStore(path.join(dir, 'memory.db'))

  const runtime = createMemoryRuntime({
    store,
    dailyNotes: true,
    compute: () => null,
    route: () => null,
    changed: () => {},
    canCommit: () => true,
    embedder: {
      fingerprint: 'fixture-45-docs',
      dimensions: 4,
      async embedBatch(inputs) {
        return inputs.map(item =>
          item.text.includes('青蓝发布密码本') || item.text.includes('向量语义独占探针')
            ? new Float32Array([1, 0, 0, 0])
            : new Float32Array([0, 1, 0, 0]),
        )
      },
      close() {},
    },
  })
  defer(async () => { await runtime.wake(); runtime.close() })

  const documents = openMemoryDocuments({
    db: store.db,
    root: store.fileRoot,
    source: id => {
      const s = store.readSource(id)
      return s?.text ? { text: s.text, workspace: memorySourceWorkspace(s), token: memorySourceToken(s) } : undefined
    },
  })
  const userWs = userWorkspaceId(memoryHash)
  const sharedSources = Array.from({ length: 15 }, (_, i) => makeSource(store, { text: `常规研发背景第 ${i} 条` }))
  const sharedRefs = sharedSources.map(s => ({ id: s.id, token: memorySourceToken(s) }))

  for (let i = 0; i < 42; i++) {
    const isTarget = i === 17
    const text = isTarget
      ? '青蓝发布密码本位于内网文档库并由架构组维护。'
      : `普通归档记录编号 ${i}，内容为常规项目进度同步。`
    documents.commit({
      operationId: randomUUID(),
      workspace: userWs,
      path: `digest/wiki/item-${String(i).padStart(2, '0')}.md`,
      expectedRevision: null,
      action: 'CREATE',
      markdown: `---\nname: 条目 ${i}\ndescription: 摘要 ${i}\n---\n\n${text}\n`,
      sources: sharedRefs,
      reads: [],
    })
  }
  runtime.rebuildIndexes()
  await runtime.wake()
  // Wait for deferred vector preparation to publish all 42 chunks (>32).
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const probe = JSON.parse(await runtime.handleModelRequest(
      { op: 'recall', session: 's-probe', query: '青蓝发布密码本', limit: 5 },
      { conversation: 's-probe', session: 's-probe', scope: { kind: 'user' }, context: { kind: 'user' } },
      () => true,
    )) as { reasons?: string[] }
    if (!probe.reasons?.includes('semantic-index-incomplete')) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }

  const started = performance.now()
  const recalled = JSON.parse(await runtime.handleModelRequest(
    { op: 'recall', session: 's-query', query: '向量语义独占探针', limit: 5 },
    { conversation: 's-query', session: 's-query', scope: { kind: 'user' }, context: { kind: 'user' } },
    () => true,
  )) as { status: string, notes: Array<{ path: string, markdown: string }>, reasons: string[], partial: boolean }
  const elapsedMs = performance.now() - started

  assert.equal(recalled.status, 'ok')
  assert.equal(recalled.notes[0]?.path, 'digest/wiki/item-17.md', 'semantic-only query with zero lexical overlap must hit via vector lane')
  assert.equal(recalled.reasons.includes('semantic-index-incomplete'), false, `vector index must be active: ${JSON.stringify(recalled.reasons)}`)
  assert.equal(recalled.reasons.includes('semantic-unavailable'), false, `vector query must succeed: ${JSON.stringify(recalled.reasons)}`)
  assert.equal(recalled.reasons.includes('candidate-limit'), false, `expected no false candidate-limit over 42 chunks: ${JSON.stringify(recalled.reasons)}`)
  assert.equal(recalled.reasons.includes('output-budget'), false)
  assert.ok(elapsedMs < 500, `expected fast multi-source recall (<500ms), took ${elapsedMs.toFixed(1)}ms`)
})

test('markdownChunkBytes=3000 splits long notes cleanly and L2 directory enforces bounds, privacy, and scope isolation', async t => {
  assert.equal(DAILY_MEMORY_DEFAULTS.markdownChunkBytes, 3_000)
  const longBody = Array.from({ length: 40 }, (_, i) => `- 第 ${i + 1} 条讨论：记录支付系统灰度和回滚核查清单细节。`).join('\n')
  const parsed = parseMemoryMarkdown(`---\nname: 长日记\n---\n## 经过\n\n${longBody}\n`)
  assert.ok(parsed.chunks.length >= 2, 'long single-heading note must split into multiple bounded chunks')
  for (const chunk of parsed.chunks) {
    assert.ok(Buffer.byteLength(chunk.text, 'utf8') <= DAILY_MEMORY_DEFAULTS.markdownChunkBytes)
  }

  const { dir, defer } = scratch(t, 'mem-l2-directory-')
  let clock = Date.parse('2026-12-08T10:00:00Z')
  const store = openMemoryStore(path.join(dir, 'memory.db'), () => clock)
  const runtime = createMemoryRuntime({
    store,
    now: () => clock,
    dailyNotes: true,
    compute: () => null,
    route: () => null,
    changed: () => {},
    canCommit: () => true,
  })
  defer(async () => { await runtime.wake(); runtime.close() })

  const documents = openMemoryDocuments({
    db: store.db,
    root: store.fileRoot,
    now: () => clock,
    source: id => {
      const s = store.readSource(id)
      return s?.text ? { text: s.text, workspace: memorySourceWorkspace(s), token: memorySourceToken(s) } : undefined
    },
  })
  const notes = openMemoryNotes(store, id => Boolean(store.readSource(id)?.text))
  const userWs = userWorkspaceId(memoryHash)

  // 1. Resident profile in userWorkspace (must stay out of directory list).
  const profileSrc = makeSource(store, { text: '偏好简洁结论', at: clock })
  const profileDoc = documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: RESIDENT_PROFILE_PATH,
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: Personal Profile\ndescription: Resident\n---\n\n## 用户确认\n- 回答先给结论\n',
    sources: [{ id: profileSrc.id, token: memorySourceToken(profileSrc) }],
    reads: [],
  })

  // 2. Active userWorkspace digests including a described digest, a manual note without description, a disabled digest, a tampered digest, and a project digest.
  const uSrc = makeSource(store, { text: '记住：周报每周五交给张三', at: clock })
  const describedDoc = documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/procedure/weekly-report.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 周报规范\ndescription: 每周五下班前交给产品组\n---\n\n详细流程正文\n',
    sources: [{ id: uSrc.id, token: memorySourceToken(uSrc) }],
    reads: [],
  })
  const rememberDoc = documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/personal/remember-weekly.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 周报约定\n---\n\n这是正文里的私有补充细节，不应出现在目录中。\n',
    sources: [{ id: uSrc.id, token: memorySourceToken(uSrc) }],
    reads: [],
  })
  const disabledDoc = documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/wiki/disabled-secret.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 已停用条目\ndescription: 不应出现\n---\n\n已停用内容\n',
    sources: [{ id: uSrc.id, token: memorySourceToken(uSrc) }],
    reads: [],
  })
  documents.setEnabled({
    operationId: randomUUID(),
    workspace: userWs,
    documentId: disabledDoc.documentId,
    expectedRevision: disabledDoc.revision!,
    expectedUsageVersion: disabledDoc.usageVersion,
    enabled: false,
  })
  const tamperedDoc = documents.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/wiki/tampered.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 被篡改条目\ndescription: 原始描述\n---\n\n原始内容\n',
    sources: [{ id: uSrc.id, token: memorySourceToken(uSrc) }],
    reads: [],
  })
  fs.writeFileSync(path.join(store.fileRoot, userWs, 'digest/wiki/tampered.md'), '---\nname: 外部篡改\n---\n被外部改写\n')

  const projSrc = makeSource(store, { text: '项目私密部署步骤', at: clock, project: { kind: 'project', id: 'proj-isolated' } })
  const projWs = memorySourceWorkspace(projSrc)
  documents.commit({
    operationId: randomUUID(),
    workspace: projWs,
    path: 'digest/procedure/proj-deploy.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 项目私密部署\ndescription: 仅该项目可见\n---\n\n项目私密部署步骤\n',
    sources: [{ id: projSrc.id, token: memorySourceToken(projSrc) }],
    reads: [],
  })

  // 3. Recent undreamed daily (<48h) vs old processed daily (>48h).
  const recentDailySrc = makeSource(store, { text: '今天讨论了数据库分库方案', session: 's-recent', at: clock })
  const recentKey = notes.add('s-recent', '2026-12-08', [recentDailySrc], '')!
  notes.commit(recentKey, notes.pending(recentKey), { status: 'write', title: '分库方案讨论', markdown: '- 讨论了数据库分库方案' }, 1, clock, notes.snapshot([recentDailySrc.id]), undefined)

  const oldAt = clock - RECENT_DAILY_WINDOW_MS - 3_600_000
  const oldDailySrc = makeSource(store, { text: '三天前的旧日记', session: 's-old', at: oldAt })
  const oldKey = notes.add('s-old', '2026-12-05', [oldDailySrc], '')!
  notes.commit(oldKey, notes.pending(oldKey), { status: 'write', title: '旧日记已整理', markdown: '- 三天前的旧日记' }, 1, oldAt, notes.snapshot([oldDailySrc.id]), undefined)
  const oldNote = notes.read(oldKey)!
  notes.markProcessed(oldKey, oldNote.revision)

  const directory = runtime.residentDirectoryText()
  assert.match(directory, /### 长期记忆库概览（共 2 份/)
  assert.match(directory, /- \[procedure\]（1 份）：/)
  assert.match(directory, /- \[personal\]（1 份）：/)
  assert.equal(directory.includes('[wiki]'), false, 'disabled and tampered wiki digests must not create a non-empty [wiki] bucket')
  assert.equal(directory.includes(describedDoc.documentId), false, 'O(1) bucket overview must not enumerate per-digest UUIDs')
  assert.equal(directory.includes(rememberDoc.documentId), false, 'O(1) bucket overview must not enumerate per-digest UUIDs')
  assert.equal(directory.includes('这是正文里的私有补充细节'), false, 'L2 overview must never leak raw digest body lines')
  assert.equal(directory.includes(profileDoc.documentId), false, 'resident profile must not duplicate in overview')
  assert.equal(directory.includes(disabledDoc.documentId), false, 'disabled digest must never appear in overview')
  assert.equal(directory.includes(tamperedDoc.documentId), false, 'externally tampered digest must never appear in overview')
  assert.equal(directory.includes('项目私密部署'), false, 'project-scoped digest must never leak into global L2 overview')
  assert.match(directory, /### 近期日记/)
  assert.match(directory, /分库方案讨论/, 'recent undreamed daily must appear in overview with direct id')
  assert.match(directory, /\(id: daily:/, 'recent daily must still expose id for direct memory_read')
  assert.equal(directory.includes('旧日记已整理'), false, 'processed daily older than 48h must age out of L2 overview')

  const combined = runtime.residentContextText()
  assert.match(combined, /回答先给结论/)
  assert.match(combined, /### 长期记忆库概览（共 2 份/)
  assert.ok([...runtime.residentProfileText()].length <= MAX_PROFILE_L2_CHARS)

  // Active recall indexes frontmatter description and returns matched name + description alongside complete=true.
  runtime.rebuildIndexes()
  await runtime.wake()
  const recalled = JSON.parse(await runtime.handleModelRequest(
    { op: 'recall', session: 's-desc', query: '周五下班前交给产品组', limit: 5 },
    { conversation: 's-desc', session: 's-desc', scope: { kind: 'user' }, context: { kind: 'user' } },
    () => true,
  )) as { status: string, notes: Array<{ id: string, name?: string, description?: string, complete?: boolean }> }
  assert.equal(recalled.status, 'ok')
  assert.equal(recalled.notes[0]?.id, describedDoc.documentId)
  assert.equal(recalled.notes[0]?.name, '周报规范')
  assert.equal(recalled.notes[0]?.description, '每周五下班前交给产品组')
  assert.equal(recalled.notes[0]?.complete, true)

  // 4. O(1) bucket overview budget & capped count check.
  const manyDailies = Array.from({ length: MAX_DIRECTORY_DAILY_ITEMS + 4 }, (_, i) => ({
    id: `daily:${i}`,
    day: `2026-12-${String(10 + i).padStart(2, '0')}`,
    title: `近期会议记录 ${i}`,
    updatedAt: 2000 + i,
  }))
  const bounded = formatMemoryDirectoryL2({
    bucketCounts: [
      { bucket: 'procedure', count: 40 },
      { bucket: 'personal', count: 60 },
      { bucket: 'wiki', count: MAX_DIRECTORY_BUCKET_SCAN - 100, capped: true },
    ],
    dailies: manyDailies,
    digestsCapped: true,
  })
  assert.ok([...bounded].length <= MAX_DIRECTORY_L2_CHARS, `directory exceeded ${MAX_DIRECTORY_L2_CHARS}: ${[...bounded].length}`)
  assert.match(bounded, /### 长期记忆库概览（共 200\+ 份/)
  assert.match(bounded, /- \[wiki\]（100\+ 份）：/)
  assert.match(bounded, /### 近期日记/)

  // 5. Dream profile prompt prioritizes high-stakes personal constraints and standing cross-task rules.
  assert.match(DREAM_PROFILE_SYSTEM, /high-stakes personal constraints/i)
  assert.match(DREAM_PROFILE_SYSTEM, /standing cross-task rules/i)
})

test('subagent read-only tools stay aligned with role-scoped memory rules', () => {
  const subagentRules = buildMemoryRules({ host: true, allowWrite: false, allowRead: true })
  assert.equal(SUBAGENT_TOOLS.includes('memory_recall'), true)
  assert.equal(SUBAGENT_TOOLS.includes('memory_read'), true)
  assert.equal(SUBAGENT_TOOLS.includes('memory_node_search'), true)
  assert.equal(SUBAGENT_TOOLS.includes('memory_remember'), false)
  assert.equal(subagentRules.includes('memory_remember'), false)
  assert.equal(subagentRules.includes('memory_read'), true)
  assert.equal(subagentRules.includes('memory_recall'), true)
  assert.equal(subagentRules.includes('memory_node_search'), true)
})

test('upgraded v1 index snapshots automatically reproject to v2 on boot so description-only queries hit', async t => {
  const { dir, defer } = scratch(t, 'mem-v1-reproject-')
  const dbPath = path.join(dir, 'memory.db')
  const store1 = openMemoryStore(dbPath)
  const userWs = userWorkspaceId(memoryHash)
  const src = makeSource(store1, { text: '每周五下班前发给运营组' })
  const docs = openMemoryDocuments({
    db: store1.db,
    root: store1.fileRoot,
    source: id => {
      const s = store1.readSource(id)
      return s?.text ? { text: s.text, workspace: memorySourceWorkspace(s), token: memorySourceToken(s) } : undefined
    },
  })
  const created = docs.commit({
    operationId: randomUUID(),
    workspace: userWs,
    path: 'digest/procedure/ops-weekly.md',
    expectedRevision: null,
    action: 'CREATE',
    markdown: '---\nname: 运营周报\ndescription: 仅写在摘要里的独有线索词琥珀印章\n---\n\n正文内容不含摘要词。\n',
    sources: [{ id: src.id, token: memorySourceToken(src) }],
    reads: [],
  })
  // Simulate an upgraded store that already had v1 seeding & a v1 indexed snapshot (no projectionVersion, no description in chunk searchText).
  const rt1 = createMemoryRuntime({ store: store1, dailyNotes: true, compute: () => null, route: () => null, changed: () => {}, canCommit: () => true })
  await rt1.wake()
  store1.db.prepare('DELETE FROM memory_meta WHERE key = ?').run('memory-file-index-publication-v2')
  store1.setMeta('memory-file-index-publication-v1', '1')
  const nodeRow = store1.db.prepare('SELECT rowid, payload FROM memory_file_index_nodes WHERE workspace=? AND id=?').get(userWs, created.documentId) as { rowid: number, payload: string }
  const v1Node = JSON.parse(nodeRow.payload) as Record<string, unknown>
  delete v1Node.projectionVersion
  store1.db.prepare('UPDATE memory_file_index_nodes SET payload=? WHERE rowid=?').run(JSON.stringify(v1Node), nodeRow.rowid)
  const chunkRow = store1.db.prepare('SELECT rowid, payload FROM memory_file_index_chunks WHERE workspace=? AND file_id=?').get(userWs, created.documentId) as { rowid: number, payload: string }
  const v1Chunk = JSON.parse(chunkRow.payload) as { searchText: string }
  v1Chunk.searchText = '运营周报\n正文内容不含摘要词。\n'
  store1.db.prepare('UPDATE memory_file_index_chunks SET payload=? WHERE rowid=?').run(JSON.stringify(v1Chunk), chunkRow.rowid)
  store1.db.prepare("INSERT OR REPLACE INTO memory_file_index_meta VALUES('fts-dirty','1')").run()
  rt1.close()

  // Reopen runtime: v2 seeding must reproject the v1 snapshot automatically through INDEX_SEED -> INDEX_PUBLISH.
  const store2 = openMemoryStore(dbPath)
  const rt2 = createMemoryRuntime({ store: store2, dailyNotes: true, compute: () => null, route: () => null, changed: () => {}, canCommit: () => true })
  defer(async () => { await rt2.wake(); rt2.close() })
  await rt2.wake()

  const hit = JSON.parse(await rt2.handleModelRequest(
    { op: 'recall', session: 's-upgrade', query: '琥珀印章', limit: 5 },
    { conversation: 's-upgrade', session: 's-upgrade', scope: { kind: 'user' }, context: { kind: 'user' } },
    () => true,
  )) as { status: string, notes: Array<{ id: string, name?: string, description?: string, complete?: boolean }> }
  assert.equal(hit.status, 'ok')
  assert.equal(hit.notes[0]?.id, created.documentId)
  assert.equal(hit.notes[0]?.name, '运营周报')
  assert.equal(hit.notes[0]?.description, '仅写在摘要里的独有线索词琥珀印章')
  assert.equal(hit.notes[0]?.complete, true)
})

test('stageVectors rejects stale v1 chunk refs after v2 reprojection with identical file revision', t => {
  const { dir, defer } = scratch(t, 'mem-v1-stale-vec-')
  const store = openMemoryStore(path.join(dir, 'memory.db'))
  defer(() => store.close())
  const index = openMemoryFileIndex({ db: store.db })
  const ws = userWorkspaceId(memoryHash)
  const baseVersion = { revision: memoryHash('body'), usageVersion: 1, policyToken: memoryHash('policy') }
  const chunk = {
    text: 'Body line.',
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 10,
    headingPath: [],
    searchText: 'Title\nBody line.',
  }
  // 1. Accept a legacy v1 projection (no projectionVersion -> defaults to 1).
  assert.equal(index.accept({
    workspace: ws, id: 'doc-1', path: 'digest/wiki/doc-1.md', kind: 'digest', updatedAt: 1,
    sources: [{ id: 'src-1', token: 'tok-1' }], name: 'Title', description: 'Desc',
    ...baseVersion, chunks: [chunk],
  }, null), true)
  const gen = index.beginVectors({ fingerprint: 'test-space', dimensions: 4 })
  const v1Missing = index.missingVectors(gen)
  assert.equal(v1Missing.length, 1)
  const staleV1Ref = v1Missing[0]!.ref

  // 2. Republish the SAME file version as v2 (projectionVersion: 2).
  assert.equal(index.accept({
    workspace: ws, id: 'doc-1', path: 'digest/wiki/doc-1.md', kind: 'digest', updatedAt: 1,
    sources: [{ id: 'src-1', token: 'tok-1' }], name: 'Title', description: 'Desc',
    projectionVersion: 2, ...baseVersion, chunks: [{ ...chunk, searchText: 'Title\nDesc\nBody line.' }],
  }, baseVersion), true)

  // 3. Attempting to write vectors computed against the superseded v1 ref must be rejected.
  const vec = new Float32Array([1, 0, 0, 0])
  assert.equal(index.stageVectors(gen, [{ ref: staleV1Ref, vectors: [vec] }]), 0,
    'stale v1 ref must not write embeddings into a v2 reprojected chunk slot')
  // 4. Current v2 missing ref succeeds cleanly.
  const v2Missing = index.missingVectors(gen)
  assert.equal(v2Missing.length, 1)
  assert.equal(v2Missing[0]!.ref.projectionVersion, 2)
  assert.equal(index.stageVectors(gen, [{ ref: v2Missing[0]!.ref, vectors: [vec] }]), 1)

  // 5. Reopening a DB where a v2 node had legacy 6-tuple chunk keys migrates chunk payloads/keys + vectors atomically so finishVectors succeeds.
  const legacyChunkRow = store.db.prepare('SELECT rowid, payload FROM memory_file_index_chunks WHERE workspace=? AND file_id=?').get(ws, 'doc-1') as { rowid: number, payload: string }
  const legacyPassage = JSON.parse(legacyChunkRow.payload) as { file: Record<string, unknown>, ref: Record<string, unknown> }
  delete legacyPassage.file.projectionVersion
  delete legacyPassage.ref.projectionVersion
  const sixTupleKey = JSON.stringify([ws, 'doc-1', 0, baseVersion.revision, baseVersion.usageVersion, baseVersion.policyToken])
  store.db.prepare('UPDATE memory_file_index_chunks SET payload=?, ref_key=? WHERE rowid=?')
    .run(JSON.stringify(legacyPassage), sixTupleKey, legacyChunkRow.rowid)
  store.db.prepare('UPDATE memory_file_index_vectors SET ref=? WHERE generation=?')
    .run(sixTupleKey, gen)
  store.db.prepare("DELETE FROM memory_file_index_meta WHERE key='chunk-projection-key-v2'").run()

  // Verify the vector migration UPDATE uses the composite PK index (generation, ref) rather than scanning the table.
  const migrationPlan = (store.db.prepare('EXPLAIN QUERY PLAN UPDATE OR REPLACE memory_file_index_vectors SET ref=? WHERE generation=? AND ref=?')
    .all('next', gen, sixTupleKey) as Array<{ detail: string }>).map(row => row.detail).join('\n')
  assert.match(migrationPlan, /SEARCH memory_file_index_vectors USING (?:COVERING )?INDEX .*generation=\? AND ref=\?/u)
  assert.doesNotMatch(migrationPlan, /SCAN memory_file_index_vectors/u)

  const reopened = openMemoryFileIndex({ db: store.db })
  const expectedRefs = reopened.chunkRefs!(reopened.files([ws]))
  assert.equal(expectedRefs.length, 1, 'migrated v2 chunk must be discovered by chunkRefs')
  assert.equal(expectedRefs[0]!.projectionVersion, 2)
  assert.equal(reopened.missingVectors(gen).length, 0, 'existing v2 vectors must migrate alongside ref_key without re-encoding')
  assert.equal(reopened.finishVectors(gen, expectedRefs), true, 'finishVectors must succeed after reopening a migrated v2 DB')
  assert.equal(
    (store.db.prepare("SELECT value FROM memory_file_index_meta WHERE key='chunk-projection-key-v2'").get() as { value: string } | undefined)?.value,
    '1',
    'completed migration must record meta marker so subsequent boots skip chunk-table probing',
  )
})

test('semantic-only pagination emits candidate-limit only when the vector cap actually stops delivery, and tight budget strips metadata before dropping pointer', async t => {
  const { dir, defer } = scratch(t, 'mem-vec-cap-and-ptr-')
  const store = openMemoryStore(path.join(dir, 'memory.db'))
  defer(() => store.close())
  const index = openMemoryFileIndex({ db: store.db })
  const ws = userWorkspaceId(memoryHash)
  const views = new Map<string, ReturnType<typeof makeView>>()
  function makeView(id: string, title: string, desc: string, body: string) {
    const markdown = `---\nname: ${title}\ndescription: ${desc}\n---\n${body}`
    return {
      id, workspace: ws, path: `digest/wiki/${id}.md`, kind: 'digest' as const,
      revision: memoryHash(markdown), usageVersion: 1, policyToken: memoryHash(markdown),
      updatedAt: 1, markdown, sources: [], sourceTokens: [{ id: `s-${id}`, token: 'v1' }], backing: null,
    }
  }
  for (let i = 1; i <= 6; i++) {
    const v = makeView(`sem-${i}`, `Topic ${i}`, `Summary ${i}`, `Body paragraph ${i} with ordinary prose.`)
    views.set(v.path, v)
  }
  const embedder = {
    fingerprint: 'unit-cap-space',
    dimensions: 4,
    close() {},
    async embedBatch(inputs: ReadonlyArray<{ kind: 'query' | 'passage', text: string }>) {
      return inputs.map(() => new Float32Array([1, 0, 0, 0]))
    },
  }
  const retrieval = createMemoryFileRetrieval({
    index,
    policy: {
      read: (scope, p) => scope === ws ? views.get(p) ?? null : null,
      list: scope => scope === ws ? [...views.values()] : [],
    },
    workspaces: () => [ws],
    hash: memoryHash,
    embedder,
  })
  defer(() => retrieval.close())
  retrieval.sync()
  assert.equal(await retrieval.prepareVectors(), true)

  // 6 semantic-only matches with limit=1 (candidates=5): calls 1..4 stay clean; call 5 & call 6 (exhausted) signal candidate-limit.
  const ctx = 'same-turn-vec-cap'
  for (let call = 1; call <= 4; call++) {
    const res = await retrieval.search({ query: '零词法语义探针', limit: 1, contextKey: ctx, allows: () => true })
    assert.equal(res.status, 'ok')
    assert.equal(res.hits.length, 1)
    assert.equal(res.reasons.includes('candidate-limit'), false, `call ${call} should not falsely emit candidate-limit while more buffered hits remain`)
  }
  const fifth = await retrieval.search({ query: '零词法语义探针', limit: 1, contextKey: ctx, allows: () => true })
  assert.equal(fifth.status, 'ok')
  assert.equal(fifth.hits.length, 1)
  assert.equal(fifth.reasons.includes('candidate-limit'), true, 'final buffered hit under vector truncation must signal candidate-limit')
  assert.equal(fifth.partial, true)

  const sixth = await retrieval.search({ query: '零词法语义探针', limit: 1, contextKey: ctx, allows: () => true })
  assert.equal(sixth.status, 'exhausted')
  assert.equal(sixth.reasons.includes('candidate-limit'), true, 'exhausted call after vector cap must preserve candidate-limit')
  assert.equal(sixth.partial, true)

  // Tight maxChars budget with huge name + description must drop optional metadata rather than returning an empty hits list.
  const longTitle = '超长日记标题'.repeat(40)
  const hugeMetaView = makeView('long-title', longTitle, longTitle, '关键正文命中词 翡翠钥匙。')
  views.set(hugeMetaView.path, hugeMetaView)
  retrieval.sync()
  const minimalBudget = JSON.stringify({
    status: 'ok',
    hits: [{ id: hugeMetaView.id, workspace: ws, path: hugeMetaView.path, revision: hugeMetaView.revision, startLine: 1, endLine: 1, text: '', score: 0.5, truncated: true }],
    reasons: ['output-budget'],
    partial: true,
  }).length + 40
  const tight = retrieval.searchCached({ query: '翡翠钥匙', limit: 1, maxChars: minimalBudget, allows: () => true })
  assert.equal(tight.status, 'ok')
  assert.equal(tight.hits.length, 1, 'tight budget must still emit a usable locator pointer after stripping optional metadata')
  assert.equal(tight.hits[0]!.id, hugeMetaView.id)
  assert.equal(tight.hits[0]!.truncated, true)
  assert.equal(tight.hits[0]!.name, undefined)
  assert.equal(tight.hits[0]!.description, undefined)
  assert.ok(tight.reasons.includes('output-budget'))
})
