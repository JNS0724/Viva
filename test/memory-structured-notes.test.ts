import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DREAM_CONSOLIDATE_SYSTEM, DREAM_PROFILE_SYSTEM } from '../src/memory/core/memory-dream-prompts.ts'
import { formatMemoryDocument } from '../src/memory/core/memory-document.ts'
import { parseMemoryMarkdown } from '../src/memory/core/memory-markdown.ts'
import { assembleNoteMarkdown, noteReply, parseNoteSections } from '../src/memory/core/memory-notes.ts'
import { openMemoryStore } from '../src/memory/node/memory-store.ts'
import { openMemoryOwner } from '../src/memory/node/owner.ts'
import {
  canonicalEligibleAnswersDigest,
  canonicalEligibleSelectionsDigest,
  questionAnswerSourceId,
  questionSelectionSourceId,
} from '../src/memory/node/question-answer-memory.ts'
import { createMemoryRuntime } from './fixtures/localized-memory-runtime.ts'
import { scratch } from './fixtures/scratch.js'

test('structured four-slot state renders bold sections in 2 clean chunks and omits empty slots', () => {
  const zh = assembleNoteMarkdown({
    title: '支付网关双写改造',
    state: {
      decisions: ['- 采用双写对账方案', '采用双写对账方案'],
      facts: ['峰值流量约 3,000 QPS'],
      open: ['待补齐灰度回滚演练'],
      proposals: [],
    },
    events: ['确认采用双写对账方案，下一步演练回滚'],
    turnAt: Date.parse('2026-11-30T02:15:00Z'),
    timezone: 'Asia/Shanghai',
  })
  assert.equal(
    zh.markdown,
    [
      '## 当前状态\n**结论与约定**\n- 采用双写对账方案',
      '**事实与背景**\n- 峰值流量约 3,000 QPS',
      '**未决与下一步**\n- 待补齐灰度回滚演练',
      '## 经过\n- [10:15] 确认采用双写对账方案，下一步演练回滚',
    ].join('\n\n'),
  )
  assert.equal(zh.markdown.includes('**待确认建议**'), false, 'empty slot must be omitted')

  const doc = formatMemoryDocument({ metadata: { name: '支付网关双写改造' }, body: zh.markdown })
  const parsed = parseMemoryMarkdown(doc)
  assert.equal(parsed.chunks.length, 2, 'bold slot headers must keep state in a single snapshot chunk + timeline chunk')
  assert.deepEqual(parsed.chunks.map(chunk => chunk.headingPath), [['当前状态'], ['经过']])
  assert.ok(parsed.chunks[0]!.text.includes('**结论与约定**') && parsed.chunks[0]!.text.includes('**未决与下一步**'))

  const en = assembleNoteMarkdown({
    title: 'Release workflow alignment',
    state: {
      decisions: ['Run typecheck and smoke before tagging'],
      facts: [],
      open: [],
      proposals: ['Consider automating changelog generation'],
    },
    events: ['Agreed on pre-release checks'],
    turnAt: Date.parse('2026-11-30T14:30:00Z'),
    timezone: 'UTC',
  })
  assert.equal(
    en.markdown,
    [
      '## Current State\n**Decisions & Agreements**\n- Run typecheck and smoke before tagging',
      '**Pending Proposals**\n- Consider automating changelog generation',
      '## Timeline\n- [14:30] Agreed on pre-release checks',
    ].join('\n\n'),
  )
})

test('all-empty four-slot state is a valid snapshot that omits Current State and clears resolved blockers', () => {
  assert.equal(
    noteReply.safeParse({
      status: 'write',
      title: '空写入',
      state: { decisions: [], facts: [], open: [], proposals: [] },
      events: [],
    }).success,
    false,
    'write with both empty state slots and empty events must be rejected in favor of skip',
  )

  assert.equal(
    noteReply.safeParse({
      status: 'write',
      title: '漏填槽位',
      state: { open: ['只填了未决项，漏掉其余三槽'] },
      events: ['新增一条进展'],
    }).success,
    false,
    'omitting any of the four slot keys must be rejected so partial deltas never silently wipe existing slots',
  )

  const parsedReply = noteReply.parse({
    status: 'write',
    title: '一次性餐厅推荐',
    state: { decisions: [], facts: [], open: [], proposals: [] },
    events: ['助手建议/提供：推荐了 A 店（人均 120 元）与 B 店（人均 95 元）'],
  })
  assert.equal(parsedReply.status, 'write')

  // 1. First card with empty state slots renders ONLY ## 经过 (1 chunk, no empty heading shell)
  const initial = assembleNoteMarkdown({
    title: '一次性餐厅推荐',
    state: parsedReply.state,
    events: parsedReply.events,
    turnAt: Date.parse('2026-11-30T04:00:00Z'),
    timezone: 'Asia/Shanghai',
  })
  assert.equal(initial.state, '')
  assert.equal(initial.markdown, '## 经过\n- [12:00] 助手建议/提供：推荐了 A 店（人均 120 元）与 B 店（人均 95 元）')
  const initialChunks = parseMemoryMarkdown(formatMemoryDocument({ metadata: { name: '一次性餐厅推荐' }, body: initial.markdown })).chunks
  assert.equal(initialChunks.length, 1)
  assert.deepEqual(initialChunks[0]!.headingPath, ['经过'])

  // 2. Resolving the sole open blocker on an existing card removes ## 当前状态 while preserving ## 经过
  const withBlocker = assembleNoteMarkdown({
    title: '连接池排障',
    state: { decisions: [], facts: [], open: ['待定位连接池泄漏原因'], proposals: [] },
    events: ['发现高峰期连接数异常增长'],
    turnAt: Date.parse('2026-11-30T06:00:00Z'),
    timezone: 'Asia/Shanghai',
  })
  assert.ok(withBlocker.markdown.includes('## 当前状态'))

  const resolved = assembleNoteMarkdown({
    existingMarkdown: withBlocker.markdown,
    title: '连接池排障',
    state: { decisions: [], facts: [], open: [], proposals: [] },
    events: ['定位并修复连接池未释放句柄，问题已闭环'],
    turnAt: Date.parse('2026-11-30T07:20:00Z'),
    timezone: 'Asia/Shanghai',
  })
  assert.equal(resolved.state, '')
  assert.equal(resolved.markdown.includes('## 当前状态'), false, 'resolved empty snapshot must drop Current State section')
  assert.equal(
    resolved.markdown,
    '## 经过\n- [14:00] 发现高峰期连接数异常增长\n- [15:20] 定位并修复连接池未释放句柄，问题已闭环',
  )
})

test('freezeState preserves an empty state on timeline-only cards instead of backfilling late state', () => {
  const timelineOnly = '## 经过\n- [15:00] 完成一次性汇率换算查询'
  assert.equal(parseNoteSections(timelineOnly).state, '')

  const afterLateTurn = assembleNoteMarkdown({
    existingMarkdown: timelineOnly,
    title: '汇率查询',
    state: { decisions: [], facts: [], open: [], proposals: ['过时的迟到建议'] },
    events: ['补充更早的一次换算记录'],
    turnAt: Date.parse('2026-11-30T06:10:00Z'),
    timezone: 'Asia/Shanghai',
    freezeState: true,
  })
  assert.equal(afterLateTurn.state, '')
  assert.equal(afterLateTurn.markdown.includes('过时的迟到建议'), false, 'freezeState must never backfill state onto an empty-state card')
  assert.equal(
    afterLateTurn.markdown,
    '## 经过\n- [14:10] 补充更早的一次换算记录\n- [15:00] 完成一次性汇率换算查询',
  )
})

test('note job validates sensitive text inside structured state slots before committing', async t => {
  const store = openMemoryStore(':memory:')
  let attempts = 0
  const memory = createMemoryRuntime({
    store,
    now: () => Date.parse('2026-11-30T10:00:00Z'),
    dailyNotes: { timezone: 'UTC', noteInterval: 1 },
    route: () => ({ provider: 'fixture', model: 'fixture' }),
    changed: () => {},
    async compute(job) {
      assert.equal(job.stage, 'note')
      attempts++
      if (attempts === 1) {
        return JSON.stringify({
          status: 'write',
          title: '安全校验测试',
          state: {
            decisions: [],
            facts: [],
            open: [],
            proposals: ['使用密钥 sk-syntheticCredential123456789 连接测试环境'],
          },
          events: ['讨论测试环境连接方式'],
        })
      }
      return JSON.stringify({
        status: 'write',
        title: '安全校验测试',
        state: {
          decisions: ['通过环境变量读取凭据，不在配置中硬编码'],
          facts: [],
          open: [],
          proposals: [],
        },
        events: ['确认测试环境凭据管理方式'],
      })
    },
  })
  t.after(() => memory.close())

  const id = randomUUID()
  const origin = { conversation: 'conv-sec', session: 'sess-sec' }
  memory.accept('我们怎么管理测试环境的连接凭据？', origin, id)
  memory.recordNoteTurn!(origin.session, [id], '建议通过环境变量注入凭据。')
  await memory.wake()
  assert.equal(attempts, 1, 'first attempt with secret in structured slot must trigger retry instead of committing')
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_daily_notes WHERE file_revision IS NOT NULL').get()?.n, 0)
})

test('Dream surfaces blocksPersonalAndProcedure and allowsPersonalOrProcedure accurately across mixed and blocked cards', async t => {
  const { dir, defer } = scratch(t, 'structured-dream-hints-')

  // Case A: Same-day card with main-human + task-assistant (no disallowed dependencyOnly)
  // allows procedure/* when citing ONLY main-human!
  let clockA = Date.parse('2026-11-30T10:00:00Z')
  const rootA = path.join(dir, 'owner-a')
  type CapturedConsolidateInput = {
    notes: Array<{ path: string, sourceIds: string[], blocksPersonalAndProcedure: boolean }>
    canonicalSources: Array<{ sourceId: string, author: string, text: string, allowsPersonalOrProcedure: boolean }>
    retry?: string
  }
  const capturedInputsA: CapturedConsolidateInput[] = []

  const ownerA = openMemoryOwner({
    root: rootA,
    hostNamespace: 'viva',
    now: () => clockA,
    dailyNotes: { noteInterval: 1, timezone: 'UTC' },
    route: () => ({ provider: 'mock', model: 'mock' }),
    readSessionRange: async () => ({ status: 'ok', assistant: '已记录并完成检查' }),
    compute: (job) => {
      if (job.stage === 'note') {
        return Promise.resolve(JSON.stringify({
          status: 'write',
          title: '发布与评审规范',
          state: {
            decisions: ['发版前必须跑 typecheck 与 smoke，评审意见先标阻塞级别'],
            facts: ['后台任务已完成当前构建检查'],
            open: [],
            proposals: [],
          },
          events: ['确立发版与评审规范，并完成后台检查'],
        }))
      }
      if (job.stage === 'dream') {
        if (job.system === DREAM_PROFILE_SYSTEM) return Promise.resolve(JSON.stringify({ action: 'NOOP' }))
        if (job.system === DREAM_CONSOLIDATE_SYSTEM) {
          const parsedA = JSON.parse(job.input) as CapturedConsolidateInput
          capturedInputsA.push(parsedA)
          const humanSource = parsedA.canonicalSources.find(s => s.author === 'user')!
          return Promise.resolve(JSON.stringify({
            operations: [{
              action: 'CREATE',
              path: 'digest/procedure/release-and-review.md',
              name: '发版与评审规范',
              description: '发版前校验步骤与评审分级要求',
              body: '发版前必须依次运行 typecheck 与 smoke。\n\n**Why:** 防止构建产物与跨进程契约回归。\n**How to apply:** 每次准备提 PR 或打发版 tag 前执行。',
              dailyPaths: [parsedA.notes[0]!.path],
              sourceIds: [humanSource.sourceId],
            }],
          }))
        }
      }
      return null
    },
  })
  defer(() => ownerA.close())
  await ownerA.recover()

  const humanId = randomUUID()
  await ownerA.settleTurn({
    sessionId: 'sess-main-a', cwd: dir, sessionKind: 'main', conversation: 'thread-a', thread: 'thread-a',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 2, turn: 1, reasonKind: 'completed',
    sources: [{ sourceId: humanId, author: 'user', sourceKind: 'main-human', profileEligible: true, text: '以后发版前必须先跑 typecheck 和 smoke，防止跨进程契约回归。', at: clockA, timezone: 'UTC' }],
    assistantText: '好的，已记下该发版流程。', at: clockA, timezone: 'UTC',
  })
  await ownerA.runtime.wake()

  const taskBriefId = randomUUID()
  const taskConclId = randomUUID()
  await ownerA.settleTurn({
    sessionId: 'sess-task-a', cwd: dir, sessionKind: 'task', conversation: 'task-conv-a', thread: 'thread-a', hostDay: '2026-11-30',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 2, turn: 1, reasonKind: 'completed',
    sources: [
      { sourceId: taskBriefId, author: 'agent', sourceKind: 'task-brief', profileEligible: false, text: '检查当前分支构建状态', at: clockA + 10, timezone: 'UTC' },
      { sourceId: taskConclId, author: 'assistant', sourceKind: 'task-assistant', profileEligible: false, text: '构建与检查均已通过', at: clockA + 20, timezone: 'UTC' },
    ],
    assistantText: '构建与检查均已通过', at: clockA + 20, timezone: 'UTC', flushNotes: true,
  })
  await ownerA.runtime.wake()
  await ownerA.runtime.runDocumentDream()

  assert.equal(capturedInputsA.length, 1, 'Dream consolidate must run on mixed topic card')
  const firstInputA = capturedInputsA[0]!
  assert.equal(firstInputA.notes.length, 1)
  assert.equal(firstInputA.notes[0]!.blocksPersonalAndProcedure, false, 'direct task sources without dependencyOnly taint must NOT mark card blocked')
  const byId = new Map(firstInputA.canonicalSources.map(s => [s.sourceId, s.allowsPersonalOrProcedure]))
  assert.equal(byId.get(humanId), true, 'main-human source must allow personal/procedure')
  assert.equal(byId.get(taskBriefId), false, 'task-brief source must disallow personal/procedure')
  assert.equal(byId.get(taskConclId), false, 'task-assistant source must disallow personal/procedure')

  const dbA = new DatabaseSync(path.join(rootA, 'memory.db'), { readOnly: true })
  defer(() => dbA.close())
  const procRows = dbA.prepare("SELECT path FROM memory_documents WHERE path='digest/procedure/release-and-review.md' AND forgotten=0").all()
  assert.equal(procRows.length, 1, 'procedure digest citing pure main-human on mixed card must commit cleanly')

  // Case B: Day-1 selection carried as dependencyOnly onto Day-2 card sets blocksPersonalAndProcedure=true
  // and surfaces the 3-condition retry hint when model mistakenly tries procedure/*
  let clockB = Date.parse('2026-11-26T10:00:00Z')
  const rootB = path.join(dir, 'owner-b')
  const consolidateInputsB: Array<{
    notes: Array<{ path: string, blocksPersonalAndProcedure: boolean }>
    canonicalSources: Array<{ sourceId: string, text: string, allowsPersonalOrProcedure: boolean }>
    retry?: string
  }> = []

  const ownerB = openMemoryOwner({
    root: rootB,
    hostNamespace: 'viva',
    now: () => clockB,
    dailyNotes: { noteInterval: 1, timezone: 'UTC' },
    route: () => ({ provider: 'mock', model: 'mock' }),
    readSessionRange: async ({ fromSeq }) => ({
      status: 'ok',
      assistant: fromSeq === 0 ? '已按 CSV 导出' : fromSeq === 3 ? '字段数正确' : '已导出第二批报表',
    }),
    compute: (job) => {
      if (job.stage === 'note') {
        return Promise.resolve(JSON.stringify({
          status: 'write',
          title: '单次导出任务',
          state: { decisions: [], facts: [], open: [], proposals: [] },
          events: ['按当次选择执行导出'],
        }))
      }
      if (job.stage === 'dream') {
        if (job.system === DREAM_PROFILE_SYSTEM) return Promise.resolve(JSON.stringify({ action: 'NOOP' }))
        if (job.system === DREAM_CONSOLIDATE_SYSTEM) {
          const parsedInput = JSON.parse(job.input)
          consolidateInputsB.push(parsedInput)
          if (!parsedInput.retry) {
            const userSrc = parsedInput.canonicalSources.find((s: { text: string }) => s.text === '继续导出第二批报表')!
            return Promise.resolve(JSON.stringify({
              operations: [{
                action: 'CREATE',
                path: 'digest/procedure/bad-selection-rule.md',
                name: '错误提炼导出规则',
                description: '错误提炼',
                body: '默认导出 CSV',
                dailyPaths: [parsedInput.notes.at(-1)!.path],
                sourceIds: [userSrc.sourceId],
              }],
            }))
          }
          return Promise.resolve(JSON.stringify({ operations: [] }))
        }
      }
      return null
    },
  })
  defer(() => ownerB.close())
  await ownerB.recover()

  const sidB = 'sess-sel-b'
  const callHash = 'e'.repeat(64)
  const selDigest = canonicalEligibleSelectionsDigest([{ id: 'q1', question: '本次导出格式？', selected: ['CSV'] }])
  const emptyAnsDigest = canonicalEligibleAnswersDigest([])
  ownerB.beginTurn({ sessionId: sidB, turn: 1, sessionKind: 'main', conversation: 'conv-b', cwd: dir })
  ownerB.recordQuestionReceipt({
    sessionId: sidB, turn: 1, callSeq: 1, callIdHash: callHash, conversationId: 'conv-b',
    answeredAt: clockB + 5, questionProfileGen: 0, answerProfileGen: 0,
    answerBatchDigest: emptyAnsDigest, selectionBatchDigest: selDigest,
  })
  const selId = questionSelectionSourceId(sidB, 1, 'call-b', 'q1')
  await ownerB.settleTurn({
    sessionId: sidB, cwd: dir, sessionKind: 'main', conversation: 'conv-b', thread: 'conv-b',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 3, turn: 1, reasonKind: 'completed',
    sources: [],
    questionAnswers: [{
      callSeq: 1, callIdHash: callHash, requestId: `1:${callHash}`, questionAt: clockB + 1,
      answerBatchDigest: emptyAnsDigest, selectionBatchDigest: selDigest, timezone: 'UTC',
      items: [],
      selectionItems: [{ sourceId: selId, questionId: 'q1', question: '本次导出格式？', selected: ['CSV'], text: 'CSV' }],
    }],
    assistantText: '已按 CSV 导出', at: clockB + 10, timezone: 'UTC',
  })
  await ownerB.runtime.wake()

  await ownerB.settleTurn({
    sessionId: sidB, cwd: dir, sessionKind: 'main', conversation: 'conv-b', thread: 'conv-b',
    inheritedSeq: 0, expectedNextSeq: 3, fromSeq: 3, toSeq: 6, turn: 2, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'user', sourceKind: 'main-human', profileEligible: true, text: '核对一下字段数', at: clockB + 20, timezone: 'UTC' }],
    assistantText: '字段数正确', at: clockB + 20, timezone: 'UTC',
  })
  await ownerB.runtime.wake()

  // Advance three days so Day-1 card (2026-11-26) ages past prevFrom (2026-11-27), leaving ONLY Day-4 card
  clockB = Date.parse('2026-11-29T10:00:00Z')
  await ownerB.settleTurn({
    sessionId: sidB, cwd: dir, sessionKind: 'main', conversation: 'conv-b', thread: 'conv-b',
    inheritedSeq: 0, expectedNextSeq: 6, fromSeq: 6, toSeq: 9, turn: 3, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'user', sourceKind: 'main-human', profileEligible: true, text: '继续导出第二批报表', at: clockB, timezone: 'UTC' }],
    assistantText: '已导出第二批报表', at: clockB, timezone: 'UTC',
  })
  await ownerB.runtime.wake()

  await ownerB.runtime.runDocumentDream()
  assert.equal(consolidateInputsB.length, 2, 'first invalid procedure attempt must retry with explicit author-guard hint')
  assert.equal(consolidateInputsB[0]!.notes.length, 1)
  assert.equal(consolidateInputsB[0]!.notes[0]!.blocksPersonalAndProcedure, true, 'card carrying dependencyOnly selection must flag blocksPersonalAndProcedure=true')
  assert.match(consolidateInputsB[1]!.retry ?? '', /blocksPersonalAndProcedure=false/)
  assert.match(consolidateInputsB[1]!.retry ?? '', /allowsPersonalOrProcedure=true/)

  // Case C: Forward acyclic sibling link in the same Dream batch ([wiki -> [[procedure]], procedure])
  // is topologically ordered and commits cleanly in a single model call without failing dream-ungrounded-link!
  const clockC = Date.parse('2026-11-30T12:00:00Z')
  const rootC = path.join(dir, 'owner-c')
  let callsC = 0
  const ownerC = openMemoryOwner({
    root: rootC,
    hostNamespace: 'viva',
    now: () => clockC,
    dailyNotes: { noteInterval: 1, timezone: 'UTC' },
    route: () => ({ provider: 'mock', model: 'mock' }),
    readSessionRange: async () => ({ status: 'ok', assistant: '已记录' }),
    compute: (job) => {
      if (job.stage === 'note') {
        return Promise.resolve(JSON.stringify({
          status: 'write',
          title: '路由架构与门禁',
          state: { decisions: ['采用水位戳路由，上线跑 30 分钟比对'], facts: [], open: [], proposals: [] },
          events: ['确认路由架构与门禁'],
        }))
      }
      if (job.stage === 'dream') {
        if (job.system === DREAM_PROFILE_SYSTEM) return Promise.resolve(JSON.stringify({ action: 'NOOP' }))
        if (job.system === DREAM_CONSOLIDATE_SYSTEM) {
          callsC++
          const p = JSON.parse(job.input) as CapturedConsolidateInput
          const u = p.canonicalSources[0]!
          const d = p.notes[0]!.path
          return Promise.resolve(JSON.stringify({
            operations: [
              {
                action: 'CREATE',
                path: 'digest/wiki/order-routing.md',
                name: '订单路由架构',
                description: '订单读写分离架构约定',
                body: '采用水位戳路由，发布前置门禁见 [[digest/procedure/shadow-gate.md#Why]]。',
                dailyPaths: [d],
                sourceIds: [u.sourceId],
              },
              {
                action: 'CREATE',
                path: 'digest/procedure/shadow-gate.md',
                name: 'Shadow 比对门禁',
                description: '切流前 30 分钟比对流程',
                body: '切流前跑满 30 分钟 shadow 比对。\n\n**Why:** 防止切流状态回退。\n**How to apply:** 所有数据库路由上线前执行。',
                dailyPaths: [d],
                sourceIds: [u.sourceId],
              },
            ],
          }))
        }
      }
      return null
    },
  })
  defer(() => ownerC.close())
  await ownerC.recover()
  await ownerC.settleTurn({
    sessionId: 'sess-c', cwd: dir, sessionKind: 'main', conversation: 'conv-c', thread: 'conv-c',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 2, turn: 1, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'user', sourceKind: 'main-human', profileEligible: true, text: '订单路由采用水位戳，且切流前跑满 30 分钟 shadow 比对。', at: clockC, timezone: 'UTC' }],
    assistantText: '已记录', at: clockC, timezone: 'UTC',
  })
  await ownerC.runtime.wake()
  await ownerC.runtime.runDocumentDream()
  assert.equal(callsC, 1, 'acyclic forward sibling link must succeed on first Dream attempt without retry')
  const dbC = new DatabaseSync(path.join(rootC, 'memory.db'), { readOnly: true })
  defer(() => dbC.close())
  const pathsC = (dbC.prepare('SELECT path FROM memory_documents WHERE forgotten=0 ORDER BY path').all() as Array<{ path: string }>).map(r => r.path)
  assert.deepEqual(pathsC, ['digest/procedure/shadow-gate.md', 'digest/wiki/order-routing.md'])

  // Case D: REFINE retaining an existing anchored link A -> B#Section while B adds task evidence and links B -> A:
  // topological sort inspects final formatted Markdown (seeing cycle A <-> B), preserves original [REFINE B, REFINE A]
  // order, and rejects procedure/A via dream-author-not-allowed!
  let clockD = Date.parse('2026-11-30T13:00:00Z')
  const rootD = path.join(dir, 'owner-d')
  let phaseD: 'seed' | 'taint' = 'seed'
  const inputsD: CapturedConsolidateInput[] = []
  const ownerD = openMemoryOwner({
    root: rootD,
    hostNamespace: 'viva',
    now: () => clockD,
    dailyNotes: { noteInterval: 1, timezone: 'UTC' },
    route: () => ({ provider: 'mock', model: 'mock' }),
    readSessionRange: async () => ({ status: 'ok', assistant: '已处理' }),
    compute: (job, _signal, tools) => {
      if (job.stage === 'note') {
        return Promise.resolve(JSON.stringify({
          status: 'write',
          title: '跨页演进校验',
          state: { decisions: ['更新规范与背景'], facts: [], open: [], proposals: [] },
          events: ['推进跨页演进'],
        }))
      }
      if (job.stage === 'dream') {
        if (job.system === DREAM_PROFILE_SYSTEM) return Promise.resolve(JSON.stringify({ action: 'NOOP' }))
        if (job.system === DREAM_CONSOLIDATE_SYSTEM) {
          return (async () => {
            const p = JSON.parse(job.input) as CapturedConsolidateInput
            inputsD.push(p)
            const d = p.notes.at(-1)!.path
            if (phaseD === 'seed') {
              const u = p.canonicalSources.find(s => s.author === 'user')!
              return JSON.stringify({
                operations: [
                  {
                    action: 'CREATE',
                    path: 'digest/wiki/service-b.md',
                    name: '服务 B 背景',
                    description: '初始纯人工背景',
                    body: '## Section\n初始纯人工架构说明。',
                    dailyPaths: [d],
                    sourceIds: [u.sourceId],
                  },
                  {
                    action: 'CREATE',
                    path: 'digest/procedure/rule-a.md',
                    name: '规程 A',
                    description: '引用 B 锚点的规程',
                    body: '执行规程参见 [[digest/wiki/service-b.md#Section]]。',
                    dailyPaths: [d],
                    sourceIds: [u.sourceId],
                  },
                ],
              })
            }
            if (p.retry) return JSON.stringify({ operations: [] })
            await tools!.executeTool({ callId: 'r-b', name: 'read', input: { path: 'digest/wiki/service-b.md' } })
            await tools!.executeTool({ callId: 'r-a', name: 'read', input: { path: 'digest/procedure/rule-a.md' } })
            const u2 = p.canonicalSources.find(s => s.author === 'user' && s.text.includes('补充规程'))!
            const task2 = p.canonicalSources.find(s => s.author === 'assistant')!
            return JSON.stringify({
              operations: [
                {
                  action: 'REFINE',
                  path: 'digest/wiki/service-b.md',
                  name: '服务 B 背景',
                  description: '合入后台任务核验数据',
                  body: '## Section\n合入后台任务数据，配套规程见 [[digest/procedure/rule-a.md]]。',
                  dailyPaths: [d],
                  sourceIds: [u2.sourceId, task2.sourceId],
                },
                {
                  action: 'REFINE',
                  path: 'digest/procedure/rule-a.md',
                  name: '规程 A',
                  description: '省略旧链接的新草稿',
                  body: '补充规程细则（草稿省略旧链接，由组装器自动保留 B#Section）。',
                  dailyPaths: [d],
                  sourceIds: [u2.sourceId],
                },
              ],
            })
          })()
        }
      }
      return null
    },
  })
  defer(() => ownerD.close())
  await ownerD.recover()
  await ownerD.settleTurn({
    sessionId: 'sess-d1', cwd: dir, sessionKind: 'main', conversation: 'conv-d', thread: 'conv-d',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 2, turn: 1, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'user', sourceKind: 'main-human', profileEligible: true, text: '建立规程 A 与服务 B 初始说明。', at: clockD, timezone: 'UTC' }],
    assistantText: '已处理', at: clockD, timezone: 'UTC',
  })
  await ownerD.runtime.wake()
  await ownerD.runtime.runDocumentDream()

  phaseD = 'taint'
  inputsD.length = 0
  clockD += 60_000
  await ownerD.settleTurn({
    sessionId: 'sess-d1', cwd: dir, sessionKind: 'main', conversation: 'conv-d', thread: 'conv-d',
    inheritedSeq: 0, expectedNextSeq: 2, fromSeq: 2, toSeq: 4, turn: 2, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'user', sourceKind: 'main-human', profileEligible: true, text: '补充规程 A 细则。', at: clockD, timezone: 'UTC' }],
    assistantText: '已处理', at: clockD, timezone: 'UTC',
  })
  await ownerD.settleTurn({
    sessionId: 'sess-d-task', cwd: dir, sessionKind: 'task', conversation: 'conv-d-task', thread: 'conv-d', hostDay: '2026-11-30',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 2, turn: 1, reasonKind: 'completed',
    sources: [{ sourceId: randomUUID(), author: 'assistant', sourceKind: 'task-assistant', profileEligible: false, text: '后台任务压测结论', at: clockD + 10, timezone: 'UTC' }],
    assistantText: '已处理', at: clockD + 10, timezone: 'UTC', flushNotes: true,
  })
  await ownerD.runtime.wake()
  await ownerD.runtime.runDocumentDream()
  assert.equal(inputsD.length, 2, 'cyclic REFINE with retained link to task-updated wiki MUST be rejected and retried')
  assert.match(inputsD[1]!.retry ?? '', /pure-user history/)

  // Case E: Custom human answer (`author: 'answer'`) whose questionContext depends on an agent `task-brief`
  // must report allowsPersonalOrProcedure=false and be rejected for procedure/*
  const clockE = Date.parse('2026-11-30T15:00:00Z')
  const rootE = path.join(dir, 'owner-e')
  const inputsE: CapturedConsolidateInput[] = []
  const ownerE = openMemoryOwner({
    root: rootE,
    hostNamespace: 'viva',
    now: () => clockE,
    dailyNotes: { noteInterval: 1, timezone: 'UTC' },
    route: () => ({ provider: 'mock', model: 'mock' }),
    readSessionRange: async () => ({ status: 'ok', assistant: '已按回答处理' }),
    compute: (job) => {
      if (job.stage === 'note') {
        return Promise.resolve(JSON.stringify({
          status: 'write',
          title: '含受限问题上下文的回答',
          state: { decisions: [], facts: ['回答了自定义内容'], open: [], proposals: [] },
          events: ['记录自定义回答'],
        }))
      }
      if (job.stage === 'dream') {
        if (job.system === DREAM_PROFILE_SYSTEM) return Promise.resolve(JSON.stringify({ action: 'NOOP' }))
        if (job.system === DREAM_CONSOLIDATE_SYSTEM) {
          const p = JSON.parse(job.input) as CapturedConsolidateInput
          inputsE.push(p)
          if (!p.retry) {
            const ans = p.canonicalSources.find(s => s.author === 'answer')!
            return Promise.resolve(JSON.stringify({
              operations: [{
                action: 'CREATE',
                path: 'digest/procedure/from-tainted-question.md',
                name: '受限问题依赖测试',
                description: '测试',
                body: '不应通过作者校验。',
                dailyPaths: [p.notes[0]!.path],
                sourceIds: [ans.sourceId],
              }],
            }))
          }
          return Promise.resolve(JSON.stringify({ operations: [] }))
        }
      }
      return null
    },
  })
  defer(() => ownerE.close())
  await ownerE.recover()

  const sidE = 'sess-ans-e'
  const callHashE = 'f'.repeat(64)
  const ansDigestE = canonicalEligibleAnswersDigest([{ id: 'q-e', question: '请补充说明？', custom: '统一采用严格模式' }])
  ownerE.beginTurn({ sessionId: sidE, turn: 1, sessionKind: 'main', conversation: 'conv-e', cwd: dir })
  ownerE.recordQuestionReceipt({
    sessionId: sidE, turn: 1, callSeq: 1, callIdHash: callHashE, conversationId: 'conv-e',
    answeredAt: clockE + 5, questionProfileGen: 0, answerProfileGen: 0,
    answerBatchDigest: ansDigestE,
  })
  const ansIdE = questionAnswerSourceId(sidE, 1, 'call-e', 'q-e')
  const agentDepIdE = randomUUID()
  await ownerE.settleTurn({
    sessionId: sidE, cwd: dir, sessionKind: 'main', conversation: 'conv-e', thread: 'conv-e',
    inheritedSeq: 0, expectedNextSeq: null, fromSeq: 0, toSeq: 3, turn: 1, reasonKind: 'completed',
    sources: [{ sourceId: agentDepIdE, author: 'agent', sourceKind: 'task-brief', profileEligible: false, text: '前序任务上下文简报', at: clockE, timezone: 'UTC' }],
    questionAnswers: [{
      callSeq: 1, callIdHash: callHashE, requestId: `1:${callHashE}`, questionAt: clockE + 1,
      answerBatchDigest: ansDigestE, timezone: 'UTC',
      items: [{ sourceId: ansIdE, questionId: 'q-e', question: '请补充说明？', text: '统一采用严格模式' }],
    }],
    assistantText: '已按回答处理', at: clockE + 10, timezone: 'UTC',
  })
  await ownerE.runtime.wake()
  await ownerE.runtime.runDocumentDream()

  assert.equal(inputsE.length, 2, 'answer with agent questionContext dependency must be rejected for procedure/*')
  const ansEntryE = inputsE[0]!.canonicalSources.find(s => s.sourceId === ansIdE)!
  assert.equal(ansEntryE.allowsPersonalOrProcedure, false, 'answer carrying agent questionContext must report allowsPersonalOrProcedure=false')
})
