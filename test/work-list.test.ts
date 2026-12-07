import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { validateArgs } from '@deepseek-ai/dsh-tools'
import { APP_DB_PRAGMAS } from '../src/backend/app-db.ts'
import { openHistoryDb } from '../src/backend/history-db.ts'
import { createRequestStore } from '../src/backend/request-store.ts'
import { createRequestRuntime } from '../src/backend/request-runtime.ts'
import { noteFor, recordedNote, REPORT, type ReportPayload } from '../src/backend/task-reports.ts'
import { createTaskStore } from '../src/backend/task-store.ts'
import { createTaskRuntime, KEEP_ARCHIVED_ARTIFACTS, KEEP_ENDED, WINDOW_ARCHIVED_LIMIT } from '../src/backend/task-runtime.ts'
import { createDshOperations } from '../src/backend/dsh-operations.ts'
import { createDshTaskSessions } from '../src/backend/dsh-task-sessions.ts'
import { createTaskSignals, taskEventOf } from '../src/backend/task-signals.ts'
import { HOST_RPC_INTERNAL_ERROR, HostRpcError } from '../src/shared/dsh-host-protocol.ts'
import { decodeAgentEvent } from '../src/renderer/agent-event-decoder.ts'
import { COMMIT_PARAMETERS } from '../plugins/routing/lib/commit.ts'
import { normalizeCommitRouteArgs, parsePlan } from '../src/shared/request-routing/protocol.ts'
import {
  ARCHIVE_AFTER_MS,
  ARCHIVED_PREVIEW_CHARS,
  assignShortTaskIds,
  COOL_AFTER_MS,
  effectiveTaskStage,
  MAX_WORK_LIST_CHARS,
  renderWorkList,
  resolveTaskIdPrefix,
  verifyTriageQuote,
  ZERO_ARTIFACT_COOL_AFTER_MS,
  type WorkListEntry,
} from '../src/shared/work-list.ts'
import type { Step } from '../plugins/trace/lib/steps.ts'

test('effectiveTaskStage transitions deterministically across live, zero-artifact Q&A, artifact tasks, and explicit triage', () => {
  const base = 1_000_000_000_000

  for (const status of ['running', 'waiting', 'interrupted'] as const) {
    assert.equal(
      effectiveTaskStage({ status, startedAt: base - 90 * 86_400_000, explicitStage: 'archived' }, base),
      'active',
      `${status} is always active`,
    )
  }

  // Zero-artifact completed task (research, analysis, Q&A): active for 24h (or on a delayed immediate report turn),
  // cooling for the next 14d, archived/expired after 24h + 14d; explicit triage still cools immediately.
  const qaDone = { status: 'done', startedAt: base, endedAt: base }
  assert.equal(effectiveTaskStage(qaDone, base + 1_000, true), 'active')
  assert.equal(effectiveTaskStage(qaDone, base + 1_000, false), 'active')
  assert.equal(effectiveTaskStage(qaDone, base + ZERO_ARTIFACT_COOL_AFTER_MS - 1, false), 'active')
  assert.equal(effectiveTaskStage(qaDone, base + ZERO_ARTIFACT_COOL_AFTER_MS, false), 'cooling')
  assert.equal(effectiveTaskStage(qaDone, base + ZERO_ARTIFACT_COOL_AFTER_MS + 60_000, true), 'active', 'delayed report turn stays active')
  assert.equal(effectiveTaskStage(qaDone, base + ZERO_ARTIFACT_COOL_AFTER_MS + ARCHIVE_AFTER_MS - 1, false), 'cooling')
  assert.equal(effectiveTaskStage(qaDone, base + ZERO_ARTIFACT_COOL_AFTER_MS + ARCHIVE_AFTER_MS, false), 'archived')
  assert.equal(effectiveTaskStage({ ...qaDone, explicitStage: 'cooling', stageAt: base + 1_000 }, base + 2_000, false), 'cooling')

  // Artifact-bearing task: active < 7d, cooling [7d, 21d), archived >= 21d.
  const codeTask = {
    status: 'done',
    startedAt: base,
    endedAt: base,
    worktrees: [{ worktreePath: '/w/.agents/worktrees/fix-1', branch: 'viva/fix-1' }],
  }
  assert.equal(effectiveTaskStage(codeTask, base + COOL_AFTER_MS - 1), 'active')
  assert.equal(effectiveTaskStage(codeTask, base + COOL_AFTER_MS), 'cooling')
  assert.equal(effectiveTaskStage(codeTask, base + COOL_AFTER_MS + ARCHIVE_AFTER_MS - 1), 'cooling')
  assert.equal(effectiveTaskStage(codeTask, base + COOL_AFTER_MS + ARCHIVE_AFTER_MS), 'archived')

  // Explicit cooling & archived triage:
  assert.equal(
    effectiveTaskStage({ ...codeTask, explicitStage: 'cooling', stageAt: base + 10_000 }, base + 20_000),
    'cooling',
  )
  assert.equal(
    effectiveTaskStage({ ...codeTask, explicitStage: 'cooling', stageAt: base + 10_000 }, base + 10_000 + ARCHIVE_AFTER_MS),
    'archived',
  )
  assert.equal(
    effectiveTaskStage({ ...codeTask, explicitStage: 'archived', stageAt: base + 10_000 }, base + 20_000),
    'archived',
  )
})

test('assignShortTaskIds and resolveTaskIdPrefix disambiguate 8-char prefixes and reject ambiguous or short partial IDs', () => {
  const idA = '6f1c2e8a-4b91-4d2c-9a10-8e3f5b12c409'
  const idB = '6f1c2e8a-4b99-4d2c-9a10-8e3f5b12c409'
  const idC = '9a41b02c-1111-4222-8333-444455556666'
  const short = 't1'
  const shortOther = 't10'

  const assigned = assignShortTaskIds([idA, idB, idC, short, shortOther])
  assert.equal(assigned.get(idC), '9a41b02c')
  assert.equal(assigned.get(idA), '6f1c2e8a-4b91')
  assert.equal(assigned.get(idB), '6f1c2e8a-4b99')
  assert.equal(assigned.get(short), 't1')

  const known = [idA, idB, idC, short, shortOther]
  assert.deepEqual(resolveTaskIdPrefix('9a41b02c', known), { ok: true, taskId: idC })
  assert.deepEqual(resolveTaskIdPrefix('6f1c2e8a', known), { ok: false, reason: 'ambiguous' })
  assert.deepEqual(resolveTaskIdPrefix('6f1c2e8a-4b91', known), { ok: true, taskId: idA })
  assert.deepEqual(resolveTaskIdPrefix('t1', known), { ok: true, taskId: 't1' })
  assert.deepEqual(resolveTaskIdPrefix('9a41', known), { ok: false, reason: 'not_found' })
})

test('verifyTriageQuote requires an exact verbatim substring of the user words', () => {
  assert.equal(verifyTriageQuote('登录鉴权那个任务，可以了，先放放吧！', '可以了，先放放'), true)
  assert.equal(verifyTriageQuote('登录鉴权那个任务，可以了，先放放吧！', ' 可以了，先放放 '), false, 'whitespace-padded quote must not pass strict literal match')
  assert.equal(verifyTriageQuote('登录鉴权那个任务，可以了，先放放吧！', '可以了先放放'), false, 'altered punctuation must not pass verbatim match')
  assert.equal(verifyTriageQuote('Cancel CSV task now', 'cancel csv task'), false, 'case-folded paraphrase must not pass verbatim match')
  assert.equal(verifyTriageQuote('那个 CSV 导出不要了，我自己修好了', '不要了，我自己修好了'), true)
  assert.equal(verifyTriageQuote('继续改一下 CSV 表头对齐', '不要了'), false)
  assert.equal(verifyTriageQuote('好', '好'), false)
})

test('renderWorkList keeps title and goal 100% unshortened, strips noise, enforces 20/10/2/3200 bounds, and excludes archived from footer', () => {
  const now = 5_000_000_000
  const longTitle = '多租户账单导出与月度对账流水核验模块重构（含跨币种汇率精度与税率拆分校验）'
  const longGoal = '在 billing 模块实现多租户月度对账单 CSV 与 PDF 双格式导出，严格保留四位小数汇率精度、分税率汇总行、异常退款冲正标记以及断网重试幂等令牌，不裁剪任何业务描述细节'

  const single = renderWorkList([
    {
      taskId: '6f1c2e8a-4b91-4d2c-9a10-8e3f5b12c409',
      title: longTitle,
      goal: longGoal,
      status: 'done',
      startedAt: now - 120_000,
      endedAt: now - 60_000,
      hasFileWrites: true,
      worktrees: [{ worktreePath: '/repo/.agents/worktrees/billing', branch: 'viva/billing-secret-branch' }],
      sameCwd: true,
    },
    {
      taskId: 'aaaa1111-2222-4333-8444-555566667777',
      title: '同标题任务',
      goal: '同标题任务',
      status: 'running',
      startedAt: now - 10_000,
      sameCwd: true,
    },
  ], { now, justReportedIds: new Set(['6f1c2e8a-4b91-4d2c-9a10-8e3f5b12c409']) })

  assert.ok(single.includes(longTitle), 'full title is never shortened')
  assert.ok(single.includes(`— 目标：${longGoal}`), 'full goal is never shortened')
  assert.ok(!single.includes('同标题任务 — 目标：同标题任务'), 'identical title and goal are deduped')
  assert.ok(!single.includes('viva/billing-secret-branch'), 'branch names are omitted from <work-list>')
  assert.ok(!single.includes('已完成'), 'default done label is omitted')
  assert.ok(single.includes('｜刚汇报'))
  assert.ok(single.includes('｜运行中'))

  // 1-year simulation: 4 active + 15 artifact cooling + 35 zero-artifact Q&A cooling + 390 archived + 2 other-cwd active
  const yearEntries: WorkListEntry[] = []
  for (let i = 0; i < 4; i++) {
    yearEntries.push({
      taskId: `act0000${i}-0000-4000-8000-000000000000`,
      title: `活跃功能 ${i}`,
      goal: `完成活跃功能 ${i} 的接口改造`,
      status: 'done',
      startedAt: now - 3_600_000 * (i + 1),
      endedAt: now - 3_600_000 * (i + 1),
      hasFileWrites: true,
      sameCwd: true,
    })
  }
  for (let i = 0; i < 15; i++) {
    yearEntries.push({
      taskId: `coolart${String(i).padStart(2, '0')}-0000-4000-8000-000000000000`,
      title: `冷却工程 ${i}`,
      goal: `实现冷却工程 ${i}`,
      status: 'done',
      startedAt: now - (COOL_AFTER_MS + i * 60_000),
      endedAt: now - (COOL_AFTER_MS + i * 60_000),
      hasFileWrites: true,
      sameCwd: true,
    })
  }
  for (let i = 0; i < 35; i++) {
    yearEntries.push({
      taskId: `coolqa${String(i).padStart(2, '0')}0-0000-4000-8000-000000000000`,
      title: `纯问答查询 ${i}`,
      status: 'done',
      startedAt: now - (ZERO_ARTIFACT_COOL_AFTER_MS + (i + 1) * 60_000),
      endedAt: now - (ZERO_ARTIFACT_COOL_AFTER_MS + (i + 1) * 60_000),
      sameCwd: true,
    })
  }
  for (let i = 0; i < 390; i++) {
    yearEntries.push({
      taskId: `arch${String(i).padStart(4, '0')}-0000-4000-8000-000000000000`,
      title: `归档任务 ${i}`,
      status: 'done',
      startedAt: now - 60 * 86_400_000,
      endedAt: now - 60 * 86_400_000,
      explicitStage: 'archived',
      hasFileWrites: true,
      sameCwd: true,
    })
  }
  for (let i = 0; i < 2; i++) {
    yearEntries.push({
      taskId: `other00${i}-0000-4000-8000-000000000000`,
      title: `其他仓任务 ${i}`,
      status: 'running',
      startedAt: now - 5_000,
      sameCwd: false,
    })
  }

  const yearRendered = renderWorkList(yearEntries, { now })
  assert.ok(yearRendered.length <= MAX_WORK_LIST_CHARS)
  const itemLines = yearRendered.split('\n').filter(line => line.startsWith('- ['))
  assert.equal(itemLines.length, 10, '4 active + 6 cooling fill = 10 items total')
  assert.ok(!yearRendered.includes('纯问答查询'), 'artifact cooling tasks fill slots ahead of zero-artifact Q&A')
  assert.ok(!yearRendered.includes('390'), 'archived tasks never pollute footer counts')
  assert.match(yearRendered, /另有 9 项已冷却任务未列出/)
  assert.match(yearRendered, /其他目录另有 2 项活跃任务/)

  // Recent zero-artifact research task stays in 活跃任务 even when justReported=false and >= 10 artifact tasks are active.
  const withRecentResearch: WorkListEntry[] = [
    ...Array.from({ length: 10 }, (_, i) => ({
      taskId: `artact${String(i).padStart(2, '0')}-0000-4000-8000-000000000000`,
      title: `代码任务 ${i}`,
      status: 'done',
      startedAt: now - (i + 2) * 3_600_000,
      endedAt: now - (i + 2) * 3_600_000,
      hasFileWrites: true,
      sameCwd: true,
    })),
    {
      taskId: 'res00001-0000-4000-8000-000000000000',
      title: '路由架构背景调查',
      goal: '调研路由模块现状与改造点',
      status: 'done',
      startedAt: now - 10 * 60_000,
      endedAt: now - 5 * 60_000,
      sameCwd: true,
    },
  ]
  const researchRendered = renderWorkList(withRecentResearch, { now })
  assert.match(researchRendered, /活跃任务（当前目录）：\n- \[res00001\] 路由架构背景调查 — 目标：调研路由模块现状与改造点 \(5m\)/)
  assert.doesNotMatch(researchRendered, /近期冷却（当前目录）：/)

  // Guardrail test: 25 active items with long unshortened goals never exceed MAX_WORK_LIST_CHARS and never truncate kept goals.
  const heavyActive: WorkListEntry[] = Array.from({ length: 25 }, (_, i) => ({
    taskId: `heavy${String(i).padStart(3, '0')}-0000-4000-8000-000000000000`,
    title: `大型模块改造任务第 ${i} 号`,
    goal: `完整保留第 ${i} 号模块的目标说明：${'包含详尽的接口契约、鉴权边界、幂等重试与回滚验收标准'.repeat(6)}【END_${i}】`,
    status: 'done',
    startedAt: now - (i + 1) * 1_000,
    endedAt: now - (i + 1) * 1_000,
    hasFileWrites: true,
    sameCwd: true,
  }))
  const guarded = renderWorkList(heavyActive, { now })
  assert.ok(guarded.length <= MAX_WORK_LIST_CHARS, `expected <= ${MAX_WORK_LIST_CHARS}, got ${guarded.length}`)
  const keptLines = guarded.split('\n').filter(line => line.startsWith('- ['))
  assert.ok(keptLines.length >= 1 && keptLines.length < 25)
  for (let i = 0; i < keptLines.length; i++) {
    assert.ok(keptLines[i]!.includes(`【END_${i}】`), `kept item ${i} must preserve full goal end marker`)
  }
  assert.match(guarded, new RegExp(`当前目录另有 ${25 - keptLines.length} 项活跃任务未展开`))

  // Strict 20-slot ceiling: 21 tiny interrupted tasks render at most 20 items + 1 overflow in footer.
  const twentyOneTiny: WorkListEntry[] = Array.from({ length: 21 }, (_, i) => ({
    taskId: `tiny${String(i).padStart(4, '0')}-0000-4000-8000-000000000000`,
    title: `短任务 ${i}`,
    status: 'interrupted',
    startedAt: now - (i + 1) * 1_000,
    endedAt: null,
    sameCwd: true,
  }))
  const capped20 = renderWorkList(twentyOneTiny, { now })
  assert.equal(capped20.split('\n').filter(line => line.startsWith('- [')).length, 20)
  assert.match(capped20, /当前目录另有 1 项活跃任务未展开/)

  // Strict first-item budget: even a single pathological item > MAX_WORK_LIST_CHARS never overflows MAX_WORK_LIST_CHARS.
  const hugeFirst = renderWorkList([{
    taskId: 'huge0000-0000-4000-8000-000000000000',
    title: '超长标题'.repeat(200),
    goal: '超长目标'.repeat(700),
    status: 'running',
    startedAt: now - 1_000,
    endedAt: null,
    sameCwd: true,
  }], { now })
  assert.ok(hugeFirst.length <= MAX_WORK_LIST_CHARS, `expected <= ${MAX_WORK_LIST_CHARS}, got ${hugeFirst.length}`)
  assert.match(hugeFirst, /当前目录另有 1 项活跃任务未展开/)
})

test('routing protocol validates triage_task, infers triage kind, and forbids simultaneous message + triage on same task', () => {
  const raw = normalizeCommitRouteArgs({
    requestId: 'r-triage-1',
    notice: '已将登录鉴权任务先放一放',
    goals: [{ goal: '搁置登录鉴权任务', disposition: 'triage_task' }],
    actions: [{ taskId: '6f1c2e8a', stage: 'cooling', quote: '登录那个先放放' }],
  })
  assert.deepEqual(validateArgs(COMMIT_PARAMETERS, raw), [])
  const parsed = parsePlan(raw)
  assert.ok('plan' in parsed)
  assert.deepEqual(parsed.plan.actions, [
    { kind: 'triage', taskId: '6f1c2e8a', stage: 'cooling', quote: '登录那个先放放' },
  ])

  const paddedQuotePlan = parsePlan({
    goals: [{ goal: '搁置登录鉴权任务', disposition: 'triage_task' }],
    actions: [{ kind: 'triage', taskId: '6f1c2e8a', stage: 'cooling', quote: ' 登录那个先放放 ' }],
  })
  assert.ok('plan' in paddedQuotePlan && paddedQuotePlan.plan.actions[0]?.kind === 'triage')
  assert.equal(paddedQuotePlan.plan.actions[0].quote, ' 登录那个先放放 ', 'parsePlan must never trim triage.quote before verbatim verification')

  const conflict = parsePlan({
    goals: [
      { goal: '补充登录任务', disposition: 'update_task' },
      { goal: '归档登录任务', disposition: 'triage_task' },
    ],
    actions: [
      { kind: 'message', taskId: '6f1c2e8a-4b91-4d2c-9a10-8e3f5b12c409', text: '再改一点' },
      { kind: 'triage', taskId: '6f1c2e8a', stage: 'archived', quote: '不要了' },
    ],
  })
  assert.ok('problem' in conflict)
  assert.match(conflict.problem, /不能在同一路由里同时对任务/)
})

test('TaskRuntime + RequestRuntime end-to-end: goal persistence, 8-char prefix resolution, triage, 1-year pruning, stateless turn-end settlement, lost-session reuseBranch handoff, query search, and branch reports', async () => {
  const rawDb = new DatabaseSync(':memory:')
  rawDb.exec(APP_DB_PRAGMAS)
  const historyDb = openHistoryDb({ db: rawDb })
  const store = createTaskStore({ db: rawDb })
  const requestStore = createRequestStore({ db: rawDb })

  let clock = 10_000_000_000
  let taskCounter = 0
  const taskIds = [
    '6f1c2e8a-4b91-4d2c-9a10-8e3f5b12c409',
    '9a41b02c-1111-4222-8333-444455556666',
    'c3d4e5f6-7777-4888-9999-000011112222',
    'f7e6d5c4-3333-4444-8555-666677778888',
  ]
  const prompts: Array<{ taskId: string, text: string }> = []
  const cancelled: string[] = []
  let nextSteerResult: { ok: boolean, reason?: string, delivery?: string } = { ok: true }
  const resumable = new Map<string, boolean>()
  const stepMap = new Map<string, Step[]>()
  const queuedReports: Array<{ key: string, payload: Record<string, unknown> }> = []

  const mainConv = historyDb.save(
    historyDb.create({ sessionId: 'main-s1', mode: 'ready', model: 'mock', cwd: '/workspace/proj' }),
    [{ role: 'user', text: 'start', receipt: null }],
  )

  const runtime = createTaskRuntime({
    db: historyDb,
    store,
    current: () => mainConv,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    stepsOf: taskId => stepMap.get(taskId) ?? [],
    effects: {
      queue: (kind, key, payload) => {
        if (kind === REPORT) queuedReports.push({ key, payload: payload as Record<string, unknown> })
      },
      cancel: (_kind, key) => {
        const idx = queuedReports.findIndex(item => item.key === key)
        if (idx >= 0) queuedReports.splice(idx, 1)
      },
      cancelStarting: (_kind, prefix) => {
        for (let i = queuedReports.length - 1; i >= 0; i--) {
          if (queuedReports[i]!.key.startsWith(prefix)) queuedReports.splice(i, 1)
        }
      },
    },
    agent: {
      startTask: async () => ({ ok: true, taskId: taskIds[taskCounter++] ?? `extra-${taskCounter}` }),
      promptTask: (taskId, text) => { prompts.push({ taskId, text }) },
      steerTask: async () => nextSteerResult,
      resumeTask: async ({ taskId }) => (resumable.get(taskId) === false ? { ok: false, reason: 'missing' } : { ok: true }),
      cancelTask: async taskId => {
        cancelled.push(taskId)
        runtime.dsh.receive({ type: 'task_end', taskId, stopReason: 'cancelled' })
        return { ok: true, confirmed: true }
      },
      closeTask: async () => {},
    },
  })

  const requests = createRequestRuntime({
    store: requestStore,
    apply: (_k, _d, write) => ({ value: write() }),
    now: () => clock,
    tasks: {
      start: ({ title, brief, goal }, place) => runtime.agent.start(brief, title, () => !place.isHalted?.(), undefined, goal),
      message: (taskId, text, place) => runtime.agent.message(taskId, text, () => !place.isHalted?.()),
      stop: taskId => runtime.agent.stop(taskId),
      triage: (taskId, stage, _place, options) => runtime.agent.triage(taskId, stage, options),
    },
  })

  // 1. Delegate with explicit goal -> persists `goal`, extracts `worktrees` + `hasFileWrites` on end, and attaches `branches` to report!
  const r1 = requests.receive({ sessionId: 'main-s1', conversationId: mainConv.id, cwd: '/workspace/proj', kind: 'prompt' })
  const d1 = await requests.decide({
    requestId: r1,
    sessionId: 'main-s1',
    plan: {
      goals: [{ goal: '给登录接口加上 JWT 刷新与过期重试', disposition: 'delegate' }],
      actions: [{ kind: 'start', title: '登录鉴权改造', brief: '实现 JWT 刷新逻辑' }],
    },
  })
  assert.equal(d1.accepted, true)
  const loginId = taskIds[0]!
  assert.equal(store.list().find(item => item.id === loginId)?.goal, '给登录接口加上 JWT 刷新与过期重试')

  stepMap.set(loginId, [
    {
      seq: 1,
      at: clock + 10,
      kind: 'tool',
      callId: 'c1',
      name: 'prepare_worktree',
      status: 'completed',
      args: { repo: '.' },
      result: {
        content: JSON.stringify({
          worktreePath: '/workspace/proj/.agents/worktrees/login-jwt',
          branch: 'viva/login-jwt',
          baseCommit: 'abc1234',
          repositoryRoot: '/workspace/proj',
          reused: false,
        }),
      },
    },
    {
      seq: 2,
      at: clock + 20,
      kind: 'tool',
      callId: 'c2',
      name: 'edit',
      status: 'completed',
      args: { file_path: '/workspace/proj/.agents/worktrees/login-jwt/src/auth.ts' },
      result: { content: 'ok' },
    },
  ])
  clock += 1_000
  const longOutput = 'JWT 刷新逻辑已完成并通过单测。' + '详细说明'.repeat(120)
  runtime.dsh.receive({ type: 'task_update', taskId: loginId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: longOutput } } })
  runtime.dsh.receive({ type: 'task_end', taskId: loginId, stopReason: 'end_turn' })

  const savedLogin = store.list().find(item => item.id === loginId)!
  assert.equal(savedLogin.hasFileWrites, true)
  assert.deepEqual(savedLogin.worktrees, [{
    worktreePath: '/workspace/proj/.agents/worktrees/login-jwt',
    branch: 'viva/login-jwt',
    repo: '.',
  }])
  const reportPayload = queuedReports.at(-1)!.payload as unknown as ReportPayload
  const reportNote = noteFor([reportPayload])
  assert.match(reportNote, /隔离分支：viva\/login-jwt/)
  assert.match(recordedNote(reportPayload), /隔离分支：viva\/login-jwt/, 'recordedNote / endedOf forwards branches to real report delivery')

  // 2. Triage via 8-char prefix (`6f1c2e8a`) to `archived` trims stored preview to <= 300 chars while keeping full output readable!
  clock += 1_000
  const r2 = requests.receive({ sessionId: 'main-s1', conversationId: mainConv.id, cwd: '/workspace/proj', kind: 'prompt' })
  const d2 = await requests.decide({
    requestId: r2,
    sessionId: 'main-s1',
    plan: {
      goals: [{ goal: '归档登录任务', disposition: 'triage_task' }],
      actions: [{ kind: 'triage', taskId: '6f1c2e8a', stage: 'archived', quote: '登录那个不要了' }],
    },
  })
  assert.ok(d2.accepted && d2.receipts[0]?.ok)
  assert.equal(d2.receipts[0]?.taskId, loginId, '8-char prefix resolves to canonical UUID on receipt')
  const archivedLogin = store.list().find(item => item.id === loginId)!
  assert.equal(archivedLogin.explicitStage, 'archived')
  assert.ok((archivedLogin.resultPreview?.length ?? 0) <= ARCHIVED_PREVIEW_CHARS)
  const fullRead = runtime.agent.query({ op: 'get', taskId: '6f1c2e8a', includeOutput: true }, { kind: 'main', cwd: '/workspace/proj' })
  assert.equal(fullRead.task.resultPreview, longOutput, 'full transcript remains readable from history-db via 8-char prefix')

  // 3. `query` search finds archived task by branch/goal keyword, and sorts active ahead of archived!
  const csvStarted = await runtime.agent.start('导出 CSV', '导出 CSV 报表', undefined, undefined, '修复导出 CSV 乱码与 JWT 鉴权头透传')
  const csvId = csvStarted.taskId
  const searchRes = runtime.agent.query({ op: 'list', query: 'jwt' }, { kind: 'main', cwd: '/workspace/proj' })
  assert.deepEqual(searchRes.tasks.map(t => t.taskId), [csvId, loginId], 'active match ranks ahead of archived match')

  // 4. Live task refuses standalone `triage` without `stop`, then accepts `[stop, triage]` together!
  await assert.rejects(() => runtime.agent.triage('9a41b02c', 'cooling'), /停止/)
  const r3 = requests.receive({ sessionId: 'main-s1', conversationId: mainConv.id, cwd: '/workspace/proj', kind: 'prompt' })
  const d3 = await requests.decide({
    requestId: r3,
    sessionId: 'main-s1',
    plan: {
      goals: [
        { goal: '停下 CSV 任务', disposition: 'stop_task' },
        { goal: '归档 CSV 任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: '9a41b02c' },
        { kind: 'triage', taskId: '9a41b02c', stage: 'cooling', quote: '先停下放放' },
      ],
    },
  })
  assert.ok(d3.accepted && d3.receipts.every(item => item.ok))
  assert.ok(cancelled.includes(csvId))
  assert.equal(store.list().find(item => item.id === csvId)?.explicitStage, 'cooling')

  // 5. Concurrent `steerTask -> idle` race on router `message`: awaits in-flight `task_end` and commits `next question` directly!
  const raceStarted = await runtime.agent.start('构建索引', '全文索引构建', undefined, undefined, '构建全文索引')
  const raceId = raceStarted.taskId
  nextSteerResult = { ok: false, reason: 'idle', delivery: 'not-sent' }
  const racePromise = runtime.agent.message('c3d4e5f6', '顺便支持前缀匹配')
  await new Promise(resolve => setTimeout(resolve, 10))
  nextSteerResult = { ok: true }
  clock += 500
  runtime.dsh.receive({ type: 'task_update', taskId: raceId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮完成' } } })
  runtime.dsh.receive({ type: 'task_end', taskId: raceId, stopReason: 'end_turn' })
  const raceMsg = await racePromise
  assert.equal(raceMsg.delivered, 'next question')
  assert.equal(prompts.at(-1)?.taskId, raceId)
  assert.equal(prompts.at(-1)?.text, '顺便支持前缀匹配', 'in-flight turn end settled directly into committed next question')
  runtime.dsh.receive({ type: 'task_end', taskId: raceId, stopReason: 'end_turn' })

  // 6. Lost DSH session on worktree-backed task triggers seamless `reuseBranch` replacement session handoff!
  runtime.dsh.gone()
  resumable.set(loginId, false)
  const handoff = await runtime.agent.message('6f1c2e8a', '把刷新窗口改成提前 5 分钟')
  assert.equal(handoff.delivered, 'handoff session')
  assert.equal(handoff.taskId, taskIds[3])
  assert.equal(handoff.replacedTaskId, loginId)
  assert.match(prompts.at(-1)?.text ?? '', /reuseBranch="viva\/login-jwt"/)
  const replacementStored = store.list().find(item => item.id === taskIds[3])!
  assert.equal(replacementStored.goal, '给登录接口加上 JWT 刷新与过期重试')
  assert.equal(replacementStored.worktrees?.[0]?.branch, 'viva/login-jwt')
  runtime.dsh.receive({ type: 'task_end', taskId: taskIds[3]!, stopReason: 'end_turn' })

  // 7. 1-year retention caps: expired zero-artifact Q&A tasks are deleted (0 archived), while up to 500 archived artifact tasks survive!
  store.add({
    id: 'expired-qa',
    segmentId: mainConv.id,
    title: '过期纯问答',
    words: '过期纯问答',
    keep: 0,
    startedAt: clock - ZERO_ARTIFACT_COOL_AFTER_MS - ARCHIVE_AFTER_MS - 5_000,
    endedAt: clock - ZERO_ARTIFACT_COOL_AFTER_MS - ARCHIVE_AFTER_MS - 5_000,
    status: 'done',
  })
  for (let i = 0; i < KEEP_ARCHIVED_ARTIFACTS + 5; i++) {
    store.add({
      id: `arch-art-${i}`,
      segmentId: mainConv.id,
      title: `归档工程 ${i}`,
      words: `归档工程 ${i}`,
      keep: 0,
      startedAt: clock - 40 * 86_400_000 + i,
      endedAt: clock - 40 * 86_400_000 + i,
      lastTouchAt: clock - 40 * 86_400_000 + i,
      explicitStage: 'archived',
      hasFileWrites: true,
      status: 'done',
    })
  }
  assert.ok(KEEP_ENDED === 30 && KEEP_ARCHIVED_ARTIFACTS === 500)
  const trigger = await runtime.agent.start('触发清理', '触发清理')
  clock += 100
  runtime.dsh.receive({ type: 'task_end', taskId: trigger.taskId, stopReason: 'end_turn' })
  const remainingIds = new Set(store.list().map(item => item.id))
  assert.equal(remainingIds.has('expired-qa'), false, 'expired zero-artifact Q&A task deleted immediately')
  const remainingArchArts = store.list().filter(item => item.id.startsWith('arch-art-'))
  assert.ok(remainingArchArts.length <= KEEP_ARCHIVED_ARTIFACTS)

  runtime.dispose()
  rawDb.close()
})

test('P1 regressions: stateless turn-end settlement (+ halted main-turn cancellation), atomic cross-cwd & multi-repo worktree handoff, stop-before-triage + confirmed stop receipts, 500-archive cold-start bounds, and live renderer decoding', async () => {
  const rawDb = new DatabaseSync(':memory:')
  rawDb.exec(APP_DB_PRAGMAS)
  const historyDb = openHistoryDb({ db: rawDb })
  const store = createTaskStore({ db: rawDb })
  const requestStore = createRequestStore({ db: rawDb })

  let clock = 20_000_000_000
  let failNextApply = false
  let currentConv = historyDb.save(
    historyDb.create({ sessionId: 'main-a', mode: 'ready', model: 'mock', cwd: '/workspace/repo-a' }),
    [{ role: 'user', text: 'start a', receipt: null }],
  )
  const convB = historyDb.save(
    historyDb.create({ sessionId: 'main-b', mode: 'ready', model: 'mock', cwd: '/workspace/repo-b' }),
    [{ role: 'user', text: 'start b', receipt: null }],
  )

  let nextIdNum = 1
  const startCalls: Array<{ cwd?: string, adoptWorktrees?: { previousSessionId: string, branches: readonly string[] } }> = []
  const closedIds: string[] = []
  const prompts: Array<{ taskId: string, text: string, threadId?: string }> = []
  let nextSteer: { ok: boolean, reason?: string, delivery?: string } = { ok: true }
  const resumeMap = new Map<string, { ok: boolean, reason?: string }>()
  const stepMap = new Map<string, Step[]>()
  const pushedEvents: unknown[] = []
  const reports: ReportPayload[] = []

  const applyWithTx = <T>(kind: string, _data: Record<string, unknown>, write: () => T): { value: T } => {
    rawDb.exec('SAVEPOINT p1_tx')
    try {
      const value = write()
      if (failNextApply && kind === 'task.started') {
        failNextApply = false
        throw new Error('simulated sqlite commit failure')
      }
      rawDb.exec('RELEASE p1_tx')
      return { value }
    } catch (err) {
      rawDb.exec('ROLLBACK TO p1_tx; RELEASE p1_tx')
      throw err
    }
  }

  const runtime = createTaskRuntime({
    db: historyDb,
    store,
    current: () => currentConv,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    apply: applyWithTx,
    publish: push => { pushedEvents.push(push) },
    stepsOf: taskId => stepMap.get(taskId) ?? [],
    effects: {
      queue: (kind, _key, payload) => { if (kind === REPORT) reports.push(payload as ReportPayload) },
      cancel: () => {},
      cancelStarting: () => {},
    },
    agent: {
      startTask: async options => {
        startCalls.push(options ?? {})
        const id = `aa00000${nextIdNum++}-1111-4222-8333-444455556666`
        return { ok: true, taskId: id }
      },
      promptTask: (taskId, text, meta) => { prompts.push({ taskId, text, threadId: meta?.threadId }) },
      steerTask: async () => nextSteer,
      resumeTask: async ({ taskId }) => resumeMap.get(taskId) ?? { ok: true },
      cancelTask: async taskId => {
        runtime.dsh.receive({ type: 'task_end', taskId, stopReason: 'cancelled' })
        return { ok: true, confirmed: true }
      },
      closeTask: async taskId => { closedIds.push(taskId) },
    },
  })

  const requests = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: ({ title, brief, goal }, place) => runtime.agent.start(brief, title, () => !place.isHalted?.(), undefined, goal),
      message: (taskId, text, place) => runtime.agent.message(taskId, text, () => !place.isHalted?.()),
      stop: taskId => runtime.agent.stop(taskId),
      triage: (taskId, stage, _place, options) => runtime.agent.triage(taskId, stage, options),
    },
  })

  // --- P1 #1: Stateless `steer -> idle` boundary never falsely acknowledges unstarted messages and uses O(1) `store.get` / `store.ids` ---
  const qTask = await runtime.agent.start('收尾边界测试', '收尾边界', undefined, undefined, '验证收尾竞态不丢消息不假回执')
  assert.equal(store.get?.(qTask.taskId)?.title, '收尾边界')
  assert.ok(store.ids?.().includes(qTask.taskId))
  await assert.rejects(
    () => runtime.agent.message(qTask.taskId.slice(0, 8), '带图跟进', undefined, {
      refs: [{ id: 'img-1' }],
      payloads: [{ id: 'img-1', mimeType: 'image/png', data: 'AAAA' }],
    }),
    /图片|image/i,
    'running turn rejects images explicitly',
  )

  // If `steerTask` returns `idle` and in-flight `task_end` settles as `done`, commits next run directly:
  nextSteer = { ok: false, reason: 'idle', delivery: 'not-sent' }
  const msg1 = `第一条跟进_${'甲'.repeat(11_000)}`
  const pendingFollowUp = runtime.agent.message(qTask.taskId.slice(0, 8), msg1)
  await new Promise(resolve => setTimeout(resolve, 10))
  nextSteer = { ok: true }
  clock += 500
  runtime.dsh.receive({ type: 'task_end', taskId: qTask.taskId, stopReason: 'end_turn' })
  const committedFollowUp = await pendingFollowUp
  assert.equal(committedFollowUp.delivered, 'next question')
  assert.equal(prompts.at(-1)?.taskId, qTask.taskId)
  assert.equal(prompts.at(-1)?.text, msg1)

  // If `steerTask` returns `idle` and in-flight `task_end` settles as `cancelled` (`stopped`), explicitly rejects without false receipt:
  nextSteer = { ok: false, reason: 'idle', delivery: 'not-sent' }
  const rejectedOnCancel = runtime.agent.message(qTask.taskId, '取消后必须明确拒绝的跟进')
  await new Promise(resolve => setTimeout(resolve, 10))
  nextSteer = { ok: true }
  clock += 500
  const promptsBeforeCancel = prompts.length
  runtime.dsh.receive({ type: 'task_end', taskId: qTask.taskId, stopReason: 'cancelled', message: '用户已停止' })
  await assert.rejects(rejectedOnCancel, /停止|stopped|没有送到/i, 'cancelled run rejects follow-up instead of claiming queued')
  assert.equal(prompts.length, promptsBeforeCancel)

  // R4 P1 #1: If user cancels the main foreground turn (`requests.endTurn({ reason: 'cancelled' })`) while `message` is waiting in `waitForTurnSettled`,
  // `end_turn` settling on the background task MUST NOT commit or dispatch a new follow-up run!
  const haltedRaceTask = await runtime.agent.start('主回合取消阻断跟进测试', '主回合取消阻断')
  nextSteer = { ok: false, reason: 'idle', delivery: 'not-sent' }
  const rHalted = requests.receive({ sessionId: 'main-a', turnId: 'fg-turn-halt', conversationId: currentConv.id, cwd: '/workspace/repo-a', kind: 'prompt' })
  const dHaltedPromise = requests.decide({
    requestId: rHalted,
    sessionId: 'main-a',
    plan: {
      goals: [{ goal: '追加要求', disposition: 'update_task' }],
      actions: [{ kind: 'message', taskId: haltedRaceTask.taskId, text: '主回合已取消，本条绝不能发出' }],
    },
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  nextSteer = { ok: true }
  requests.endTurn({ sessionId: 'main-a', turnId: 'fg-turn-halt', reason: 'cancelled' })
  const promptsBeforeHaltedEnd = prompts.length
  clock += 500
  runtime.dsh.receive({ type: 'task_end', taskId: haltedRaceTask.taskId, stopReason: 'end_turn' })
  const dHalted = await dHaltedPromise
  assert.ok(dHalted.accepted)
  assert.equal(dHalted.receipts[0]?.ok, false, 'halted foreground turn rejects pending message receipt')
  assert.equal(prompts.length, promptsBeforeHaltedEnd, 'halted foreground turn never dispatches new background prompt')
  assert.equal(store.get?.(haltedRaceTask.taskId)?.status, 'done', 'background task stays ended rather than restarting')

  // --- P1 #2, #3, #4: First-run interrupted worktree in repo-a resumed from repo-b, atomic rollback, then atomic handoff + redirect ---
  currentConv = historyDb.get(currentConv.id)!.conversation
  const wtTask = await runtime.agent.start('跨目录工作树任务', '仓库 A 改造', undefined, undefined, '在仓库 A 完成鉴权改造')
  const longWorktreePath = `/workspace/repo-a/${'deep-segment-'.repeat(22)}/.agents/worktrees/auth-branch`
  stepMap.set(wtTask.taskId, [{
    seq: 1,
    at: clock + 5,
    kind: 'tool',
    callId: 'wt-call-1',
    name: 'prepare_worktree',
    status: 'completed',
    args: {},
    result: {
      content: JSON.stringify({
        worktreePath: longWorktreePath,
        branch: 'viva/repo-a-auth',
        baseCommit: '1234567',
        repositoryRoot: '/workspace/repo-a',
        reused: false,
      }),
    },
  }])
  // Simulate DSH disconnect BEFORE first `task_end` (so StoredTask has NO `worktrees` yet, status becomes `interrupted`!)
  runtime.dsh.gone()
  assert.equal(store.list().find(item => item.id === wtTask.taskId)?.worktrees, undefined)

  // Switch foreground to workspace B (`/workspace/repo-b`):
  currentConv = convB

  // Transient `unavailable` must NOT trigger lost-session handoff:
  resumeMap.set(wtTask.taskId, { ok: false, reason: 'unavailable' })
  await assert.rejects(() => runtime.agent.message(wtTask.taskId, '继续做'), /不支持|连接|不可用|unavailable|background/i)
  assert.equal(store.list().find(item => item.id === wtTask.taskId)?.explicitStage, undefined)

  // Genuine `missing` session + injected SQLite failure -> rolls back atomically, closes new session, never prompts!
  resumeMap.set(wtTask.taskId, { ok: false, reason: 'missing' })
  failNextApply = true
  const promptsBeforeFail = prompts.length
  await assert.rejects(() => runtime.agent.message(wtTask.taskId, '继续做'), /simulated sqlite commit failure/)
  assert.equal(prompts.length, promptsBeforeFail, 'failed handoff transaction must not prompt replacement task')
  assert.equal(closedIds.length, 1, 'failed handoff transaction must close newly acquired session')
  assert.equal(store.list().find(item => item.id === wtTask.taskId)?.explicitStage, undefined, 'old task remains unarchived on rollback')
  assert.equal(
    runtime.agent.query({ op: 'get', taskId: wtTask.taskId }, { kind: 'main', cwd: '/workspace/repo-b' }).task.status,
    'interrupted',
    'registry checkpoint restored old interrupted status on rollback',
  )

  // Retry succeeds atomically in `/workspace/repo-a` with host-bound `adoptWorktrees` grant and unclipped path!
  const handoffOk = await runtime.agent.message(wtTask.taskId, '继续在原分支加上审计日志')
  assert.equal(handoffOk.delivered, 'handoff session')
  const replacementId = handoffOk.taskId
  assert.notEqual(replacementId, wtTask.taskId)
  assert.deepEqual(startCalls.at(-1), {
    cwd: '/workspace/repo-a',
    adoptWorktrees: { previousSessionId: wtTask.taskId, branches: ['viva/repo-a-auth'] },
  })
  const oldAfterHandoff = store.list().find(item => item.id === wtTask.taskId)!
  assert.equal(oldAfterHandoff.explicitStage, 'archived')
  assert.equal(oldAfterHandoff.status, 'stopped')
  assert.equal(oldAfterHandoff.replacedByTaskId, replacementId)
  assert.equal(oldAfterHandoff.worktrees?.[0]?.worktreePath, longWorktreePath, 'stored worktreePath is never clipped with ellipsis')
  const oldInRegistry = runtime.agent.query({ op: 'get', taskId: wtTask.taskId }, { kind: 'main', cwd: '/workspace/repo-b' }).task
  assert.equal(oldInRegistry.status, 'stopped', 'old interrupted task immediately transitions to stopped in registry')
  assert.equal(oldInRegistry.explicitStage, 'archived')

  const replacementRow = store.list().find(item => item.id === replacementId)!
  assert.equal(replacementRow.cwd, '/workspace/repo-a', 'replacement task preserves original repo-a cwd')
  assert.equal(historyDb.get(replacementRow.segmentId)?.conversation.cwd, '/workspace/repo-a')
  assert.match(prompts.at(-1)?.text ?? '', /repo="\.", reuseBranch="viva\/repo-a-auth"/)

  // Retrying follow-up against `oldTaskId` redirects to `replacementId` instead of spawning a duplicate replacement!
  const redirected = await runtime.agent.message(wtTask.taskId, '顺便补一条单测')
  assert.equal(redirected.taskId, replacementId)
  assert.equal(redirected.replacedTaskId, wtTask.taskId)
  assert.equal(redirected.delivered, 'into its turn')
  runtime.dsh.receive({ type: 'task_end', taskId: replacementId, stopReason: 'end_turn' })

  // R4 P1 #4: Multi-repo task where Turn 1 saved `worktrees: [repo-a]`, then Turn 2 added `repo-b` in trace before losing session ->
  // handoff merges trace onto stored worktrees so BOTH `viva/multi-a` and `viva/multi-b` are adopted!
  const multiRepoTask = await runtime.agent.start('双仓联动改造', '双仓联动', undefined, undefined, '同步修改 repo-a 与 repo-b 接口契约')
  stepMap.set(multiRepoTask.taskId, [{
    seq: 1,
    at: clock + 1,
    kind: 'tool',
    callId: 'mr-1',
    name: 'prepare_worktree',
    status: 'completed',
    args: { repo: 'repo-a' },
    result: {
      content: JSON.stringify({
        worktreePath: '/workspace/repo-a/.agents/worktrees/multi-a',
        branch: 'viva/multi-a',
        baseCommit: 'aaa1111',
        repositoryRoot: '/workspace/repo-a',
        reused: false,
      }),
    },
  }])
  clock += 100
  runtime.dsh.receive({ type: 'task_end', taskId: multiRepoTask.taskId, stopReason: 'end_turn' })
  assert.equal(store.get?.(multiRepoTask.taskId)?.worktrees?.length, 1)
  await runtime.agent.message(multiRepoTask.taskId, '第二轮顺便把 repo-b 的消费方也改了')
  stepMap.set(multiRepoTask.taskId, [
    ...(stepMap.get(multiRepoTask.taskId) ?? []),
    {
      seq: 2,
      at: clock + 10,
      kind: 'tool',
      callId: 'mr-2',
      name: 'prepare_worktree',
      status: 'completed',
      args: { repo: 'repo-b' },
      result: {
        content: JSON.stringify({
          worktreePath: '/workspace/repo-b/.agents/worktrees/multi-b',
          branch: 'viva/multi-b',
          baseCommit: 'bbb2222',
          repositoryRoot: '/workspace/repo-b',
          reused: false,
        }),
      },
    },
  ])
  runtime.dsh.gone()
  resumeMap.set(multiRepoTask.taskId, { ok: false, reason: 'missing' })
  const multiHandoff = await runtime.agent.message(multiRepoTask.taskId, '继续完成双仓联调测试')
  assert.equal(multiHandoff.delivered, 'handoff session')
  assert.deepEqual(startCalls.at(-1)?.adoptWorktrees, {
    previousSessionId: multiRepoTask.taskId,
    branches: ['viva/multi-a', 'viva/multi-b'],
  }, 'handoff merges newly created turn-2 worktree with persisted turn-1 worktree')
  assert.match(prompts.at(-1)?.text ?? '', /reuseBranch="viva\/multi-a"/)
  assert.match(prompts.at(-1)?.text ?? '', /reuseBranch="viva\/multi-b"/)
  runtime.dsh.receive({ type: 'task_end', taskId: multiHandoff.taskId, stopReason: 'end_turn' })

  // --- P1 #6: `[triage, stop]` runs `stop` first; failed `stop` blocks `triage`; `requestStore` settles `triage` receipt ---
  const liveForTriage = await runtime.agent.start('运行中归整顺序校验', '归整顺序测试')
  const reqOrder = requests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const decOrder = await requests.decide({
    requestId: reqOrder,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '归档任务', disposition: 'triage_task' },
        { goal: '停止任务', disposition: 'stop_task' },
      ],
      actions: [
        // Deliberately place `triage` BEFORE `stop`!
        { kind: 'triage', taskId: liveForTriage.taskId.slice(0, 8), stage: 'archived', quote: '停掉不要了' },
        { kind: 'stop', taskId: liveForTriage.taskId.slice(0, 8) },
      ],
    },
  })
  assert.ok(decOrder.accepted && decOrder.receipts[0]?.ok && decOrder.receipts[1]?.ok)
  assert.equal(decOrder.receipts[0]?.kind, 'triage')
  assert.equal(decOrder.receipts[0]?.taskId, liveForTriage.taskId)
  const storedOrderActions = requestStore.actions(reqOrder)
  assert.equal(storedOrderActions[0]?.status, 'done', 'triage action settled from pending to done in requestStore')
  assert.equal(storedOrderActions[0]?.taskId, liveForTriage.taskId)
  runtime.dsh.receive({ type: 'task_end', taskId: liveForTriage.taskId, stopReason: 'cancelled' })

  // And if `stop` fails on a live task, `triage` MUST NOT proceed and settles as `failed` in `requestStore`:
  const liveStopFail = await runtime.agent.start('停止失败阻塞归整测试', '停止失败测试')
  const failingRequests = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: () => Promise.reject(new Error('unused')),
      message: () => Promise.reject(new Error('unused')),
      stop: async () => { throw new Error('simulated cancel failure') },
      triage: (taskId, stage, _place, options) => runtime.agent.triage(taskId, stage, options),
    },
  })
  const reqStopFail = failingRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const decStopFail = await failingRequests.decide({
    requestId: reqStopFail,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '停止任务', disposition: 'stop_task' },
        { goal: '归档任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: liveStopFail.taskId },
        { kind: 'triage', taskId: liveStopFail.taskId, stage: 'archived', quote: '停掉不要了' },
      ],
    },
  })
  assert.ok(decStopFail.accepted)
  assert.equal(decStopFail.receipts[0]?.ok, false)
  assert.equal(decStopFail.receipts[1]?.ok, false, 'failed stop must prevent live triage')
  assert.equal(store.list().find(item => item.id === liveStopFail.taskId)?.explicitStage, undefined)
  assert.deepEqual(requestStore.actions(reqStopFail).map(a => a.status), ['failed', 'failed'])
  runtime.dsh.receive({ type: 'task_end', taskId: liveStopFail.taskId, stopReason: 'cancelled' })

  // --- P1 #8: Archived error task with 1,200-char terminalMessage keeps full 1,200-char output readable ---
  const errTask = await runtime.agent.start('编译失败检查', '构建失败产物任务')
  stepMap.set(errTask.taskId, [{
    seq: 1,
    at: clock + 10,
    kind: 'tool',
    callId: 'w-err',
    name: 'write',
    status: 'completed',
    args: { file_path: '/workspace/repo-b/src/broken.ts' },
    result: { content: 'ok' },
  }])
  const fullTerminalError = `ERROR_HEAD_${'编译报错堆栈详情_'.repeat(130)}_ERROR_TAIL`
  assert.ok(fullTerminalError.length > 1_100)
  clock += 500
  runtime.dsh.receive({ type: 'task_end', taskId: errTask.taskId, stopReason: 'error', message: fullTerminalError })
  await runtime.agent.triage(errTask.taskId, 'archived')

  const archivedErrRow = store.list().find(item => item.id === errTask.taskId)!
  assert.ok((archivedErrRow.resultPreview?.length ?? 0) <= ARCHIVED_PREVIEW_CHARS, 'stored preview trimmed to <= 300 chars')
  assert.equal(archivedErrRow.terminalMessage, fullTerminalError, 'persisted terminalMessage preserved intact')
  const errOut = runtime.agent.query({ op: 'get', taskId: errTask.taskId, includeOutput: true }, { kind: 'main', cwd: '/workspace/repo-b' })
  assert.equal(errOut.task.resultPreview, fullTerminalError)
  assert.equal(errOut.task.outputTotalChars, fullTerminalError.length)
  assert.equal(errOut.task.outputTruncated, false)

  // --- P2 #1: Production `decodeAgentEvent` preserves `explicitStage`, `lastTouchAt`, `hasFileWrites`, and `worktrees` ---
  const latestPush = [...pushedEvents].reverse().find(
    (item): item is { type: 'task_snapshot', snapshot: Record<string, unknown> } =>
      Boolean(item && typeof item === 'object' && (item as { type?: unknown }).type === 'task_snapshot' && (item as { taskId?: unknown }).taskId === errTask.taskId),
  )
  assert.ok(latestPush)
  const decoded = decodeAgentEvent(latestPush)
  assert.equal(decoded?.type, 'task_snapshot')
  if (decoded?.type === 'task_snapshot') {
    assert.equal(decoded.snapshot.explicitStage, 'archived')
    assert.equal(decoded.snapshot.hasFileWrites, true)
  }

  // --- R2 #1: `steer -> idle` interrupted by `dsh.gone()` immediately rejects instead of silently losing or hanging ---
  const goneRaceTask = await runtime.agent.start('断连明确拒收测试', '断连拒收')
  nextSteer = { ok: false, reason: 'idle', delivery: 'not-sent' }
  const goneFollowUp = runtime.agent.message(goneRaceTask.taskId, '断连时未送达应立即返回失败回执')
  await new Promise(resolve => setTimeout(resolve, 10))
  nextSteer = { ok: true }
  runtime.dsh.gone()
  await assert.rejects(goneFollowUp, /停止|stopped|没有送到/i, 'dsh.gone() wakes waiter and rejects follow-up cleanly')

  // --- R2 #2 & #4 + R3 #3: Real `createDshOperations` + `createDshTaskSessions` classifies RPC timeout as `unavailable` and rejects `triage` when `cancel` RPC fails, hangs, or prompt rejects on socket close ---
  let cancelMode: 'reject' | 'hang' | 'socket_close' | 'succeed' = 'reject'
  let resolvePromptRpc!: (val: { stopReason: 'end_turn' | 'cancelled' }) => void
  let rejectPromptRpc!: (err: Error) => void
  const ops = createDshOperations({
    connection: () => ({
      prompt: () => new Promise((resolve, reject) => {
        resolvePromptRpc = resolve
        rejectPromptRpc = reject
      }),
      cancel: () => {
        if (cancelMode === 'reject') return Promise.reject(new Error('rpc disconnected during cancel'))
        if (cancelMode === 'hang') return new Promise(() => {})
        if (cancelMode === 'socket_close') {
          rejectPromptRpc(new Error('IPC socket closed'))
          return Promise.resolve({})
        }
        resolvePromptRpc({ stopReason: 'cancelled' })
        return Promise.resolve({})
      },
    }),
    cancelPermissions: () => {},
    streamUpdate: () => {},
  })
  let resumeErrorMode: 'timeout' | 'not_resumable' = 'timeout'
  let realDshRuntimeRef: ReturnType<typeof createTaskRuntime> | null = null
  const realSessions = createDshTaskSessions({
    connection: () => ({
      setSessionConfigOption: async () => ({ configOptions: [] }),
      closeSession: async () => ({}),
    }),
    acquire: {
      resume: async () => {
        if (resumeErrorMode === 'timeout') throw new Error('RPC request timed out after 30000ms')
        throw new Error('Invalid params: session is not resumable: dead-id')
      },
      fresh: async () => ({ sessionId: 'real-dsh-task-1', configOptions: [] }),
    },
    foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
    canResume: () => true,
    prepareFresh: () => {},
    operations: ops,
    permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
    questions: { declineTask: () => {}, pendingOf: () => [] },
    steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
    emit: ev => realDshRuntimeRef?.dsh.receive(ev),
    describeError: err => err instanceof Error ? err.message : String(err),
    goneMessage: () => 'gone',
    stoppedMessage: () => 'stopped',
  })

  const timeoutResume = await realSessions.resumeTask({ taskId: 'dead-id', cwd: '/workspace/repo-b' })
  assert.deepEqual(timeoutResume, { ok: false, reason: 'unavailable' }, 'RPC timeout must classify as unavailable, never missing')
  resumeErrorMode = 'not_resumable'
  const goneResume = await realSessions.resumeTask({ taskId: 'dead-id', cwd: '/workspace/repo-b' })
  assert.deepEqual(goneResume, { ok: false, reason: 'missing' }, 'explicit non-resumable error classifies as missing')

  // Real DSH cancel rejection must fail BOTH `stop` and `triage`!
  const realDshRuntime = createTaskRuntime({
    db: historyDb,
    store,
    current: () => convB,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    apply: applyWithTx,
    agent: {
      startTask: opts => realSessions.startTask(opts),
      promptTask: (id, txt, meta, imgs) => realSessions.promptTask(id, txt, meta, imgs),
      steerTask: (id, txt, meta) => realSessions.steerTask(id, txt, meta),
      resumeTask: req => realSessions.resumeTask(req),
      cancelTask: (id, opts) => realSessions.cancelTask(id, opts),
      closeTask: id => realSessions.closeTask(id),
    },
  })
  realDshRuntimeRef = realDshRuntime
  const realRequests = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: ({ title, brief, goal }) => realDshRuntime.agent.start(brief, title, undefined, undefined, goal),
      message: (taskId, text) => realDshRuntime.agent.message(taskId, text),
      stop: taskId => realDshRuntime.agent.stop(taskId),
      triage: (taskId, stage, _place, options) => realDshRuntime.agent.triage(taskId, stage, options),
    },
  })
  const startedReal = await realDshRuntime.agent.start('真实取消链路测试', '真实取消链路')
  await new Promise(resolve => setTimeout(resolve, 10))
  cancelMode = 'reject'
  const rRealReject = realRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dRealReject = await realRequests.decide({
    requestId: rRealReject,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '停止任务', disposition: 'stop_task' },
        { goal: '归档任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: startedReal.taskId },
        { kind: 'triage', taskId: startedReal.taskId, stage: 'archived', quote: '停掉不要了' },
      ],
    },
  })
  assert.ok(dRealReject.accepted)
  assert.deepEqual(dRealReject.receipts.map(r => r.ok), [false, false], 'rejected DSH cancel RPC fails both stop and triage')
  assert.equal(store.list().find(item => item.id === startedReal.taskId)?.explicitStage, undefined)

  // Now let cancel ACK succeed while prompt RPC rejects (socket close): `confirmed` is false, so BOTH `stop` AND `triage` MUST fail!
  cancelMode = 'socket_close'
  const rSocketClose = realRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dSocketClose = await realRequests.decide({
    requestId: rSocketClose,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '停止任务', disposition: 'stop_task' },
        { goal: '冷却任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: startedReal.taskId },
        { kind: 'triage', taskId: startedReal.taskId, stage: 'cooling', quote: '先停掉放一放' },
      ],
    },
  })
  assert.ok(dSocketClose.accepted)
  assert.deepEqual(dSocketClose.receipts.map(r => r.ok), [false, false], 'prompt socket-close after cancel ACK is unconfirmed and fails both stop and triage')
  assert.deepEqual(requestStore.actions(rSocketClose).map(a => a.status), ['failed', 'failed'])
  assert.equal(store.list().find(item => item.id === startedReal.taskId)?.explicitStage, undefined)

  // Standalone `stop` when `cancel` RPC never ACKs (`confirmed: false` after deadline) MUST also report `ok: false` (`failed`)!
  const unconfirmedOps = createDshOperations({
    connection: () => ({
      prompt: () => new Promise(() => {}),
      cancel: () => new Promise(() => {}),
    }),
    cancelPermissions: () => {},
    streamUpdate: () => {},
  })
  void unconfirmedOps.run({
    sessionId: 'hang-session',
    prompt: [{ type: 'text', text: 'long running' }],
    onEnd: () => {},
    onError: () => {},
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  const unconfirmedCancel = await unconfirmedOps.cancelConfirmed('hang-session', () => {}, { graceMs: 20 })
  unconfirmedOps.dispose()
  assert.equal(unconfirmedCancel.confirmed, false)
  const unconfirmedStopRequests = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: () => Promise.reject(new Error('unused')),
      message: () => Promise.reject(new Error('unused')),
      stop: async taskId => ({ taskId, stopped: true, confirmed: unconfirmedCancel.confirmed }),
    },
  })
  const rStandaloneStop = unconfirmedStopRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dStandaloneStop = await unconfirmedStopRequests.decide({
    requestId: rStandaloneStop,
    sessionId: 'main-b',
    plan: {
      goals: [{ goal: '单独停止卡住任务', disposition: 'stop_task' }],
      actions: [{ kind: 'stop', taskId: startedReal.taskId }],
    },
  })
  assert.ok(dStandaloneStop.accepted)
  assert.equal(dStandaloneStop.receipts[0]?.ok, false, 'unconfirmed standalone stop must never settle as ok: true')
  assert.deepEqual(requestStore.actions(rStandaloneStop).map(a => a.status), ['failed'])

  // Start a second real task and test confirmed native cancellation (`cancelMode = 'succeed'`):
  const realSessions2 = createDshTaskSessions({
    connection: () => ({
      setSessionConfigOption: async () => ({ configOptions: [] }),
      closeSession: async () => ({}),
    }),
    acquire: {
      resume: async () => ({ configOptions: [] }),
      fresh: async () => ({ sessionId: 'real-dsh-task-2', configOptions: [] }),
    },
    foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
    canResume: () => true,
    prepareFresh: () => {},
    operations: ops,
    permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
    questions: { declineTask: () => {}, pendingOf: () => [] },
    steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
    emit: ev => realDshRuntimeRef?.dsh.receive(ev),
    describeError: err => err instanceof Error ? err.message : String(err),
    goneMessage: () => 'gone',
    stoppedMessage: () => 'stopped',
  })
  const realDshRuntime2 = createTaskRuntime({
    db: historyDb,
    store,
    current: () => convB,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    apply: applyWithTx,
    agent: {
      startTask: opts => realSessions2.startTask(opts),
      promptTask: (id, txt, meta, imgs) => realSessions2.promptTask(id, txt, meta, imgs),
      steerTask: (id, txt, meta) => realSessions2.steerTask(id, txt, meta),
      resumeTask: req => realSessions2.resumeTask(req),
      cancelTask: (id, opts) => realSessions2.cancelTask(id, opts),
      closeTask: id => realSessions2.closeTask(id),
    },
  })
  realDshRuntimeRef = realDshRuntime2
  const realRequests2 = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: ({ title, brief, goal }) => realDshRuntime2.agent.start(brief, title, undefined, undefined, goal),
      message: (taskId, text) => realDshRuntime2.agent.message(taskId, text),
      stop: taskId => realDshRuntime2.agent.stop(taskId),
      triage: (taskId, stage, _place, options) => realDshRuntime2.agent.triage(taskId, stage, options),
    },
  })
  const startedReal2 = await realDshRuntime2.agent.start('真实确认取消测试', '真实确认取消')
  await new Promise(resolve => setTimeout(resolve, 10))
  cancelMode = 'succeed'
  const rRealOk = realRequests2.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dRealOk = await realRequests2.decide({
    requestId: rRealOk,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '停止任务', disposition: 'stop_task' },
        { goal: '归档任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: startedReal2.taskId },
        { kind: 'triage', taskId: startedReal2.taskId, stage: 'cooling', quote: '先停掉放一放' },
      ],
    },
  })
  assert.ok(dRealOk.accepted)
  assert.deepEqual(dRealOk.receipts.map(r => r.ok), [true, true], 'confirmed DSH cancel settles both stop and triage as done')
  assert.equal(store.list().find(item => item.id === startedReal2.taskId)?.explicitStage, 'cooling')
  assert.equal(store.list().find(item => item.id === startedReal2.taskId)?.status, 'stopped')
  realDshRuntime2.dispose()
  realDshRuntime.dispose()

  // --- R5 P1 #1: Multi-turn unconfirmed `stop` stays unconfirmed across retries (`[stop, triage]` + `message`) until native prompt actually settles! ---
  let resolveHungPrompt!: (val: { stopReason: 'end_turn' | 'cancelled' }) => void
  let hungPromptCalls = 0
  const multiTurnOps = createDshOperations({
    connection: () => ({
      prompt: () => {
        hungPromptCalls += 1
        return new Promise(resolve => { resolveHungPrompt = resolve })
      },
      cancel: async () => ({}),
    }),
    cancelPermissions: () => {},
    streamUpdate: () => {},
  })
  let multiTurnRuntimeRef: ReturnType<typeof createTaskRuntime> | null = null
  const multiTurnSessions = createDshTaskSessions({
    connection: () => ({
      setSessionConfigOption: async () => ({ configOptions: [] }),
      closeSession: async () => ({}),
    }),
    acquire: {
      resume: async () => ({ configOptions: [] }),
      fresh: async () => ({ sessionId: 'real-dsh-hung-1', configOptions: [] }),
    },
    foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
    canResume: () => true,
    prepareFresh: () => {},
    operations: multiTurnOps,
    permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
    questions: { declineTask: () => {}, pendingOf: () => [] },
    steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
    emit: ev => multiTurnRuntimeRef?.dsh.receive(ev),
    describeError: err => err instanceof Error ? err.message : String(err),
    goneMessage: () => 'gone',
    stoppedMessage: () => 'stopped',
  })
  const multiTurnRuntime = createTaskRuntime({
    db: historyDb,
    store,
    current: () => convB,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    apply: applyWithTx,
    agent: {
      startTask: opts => multiTurnSessions.startTask(opts),
      promptTask: (id, txt, meta, imgs) => multiTurnSessions.promptTask(id, txt, meta, imgs),
      steerTask: (id, txt, meta) => multiTurnSessions.steerTask(id, txt, meta),
      resumeTask: req => multiTurnSessions.resumeTask(req),
      cancelTask: (id, opts) => multiTurnSessions.cancelTask(id, { ...opts, graceMs: 25 }),
      closeTask: id => multiTurnSessions.closeTask(id),
    },
  })
  multiTurnRuntimeRef = multiTurnRuntime
  const multiTurnRequests = createRequestRuntime({
    store: requestStore,
    apply: applyWithTx,
    now: () => clock,
    tasks: {
      start: ({ title, brief, goal }) => multiTurnRuntime.agent.start(brief, title, undefined, undefined, goal),
      message: (taskId, text) => multiTurnRuntime.agent.message(taskId, text),
      stop: taskId => multiTurnRuntime.agent.stop(taskId),
      triage: (taskId, stage, _place, options) => multiTurnRuntime.agent.triage(taskId, stage, options),
    },
  })
  const hungTask = await multiTurnRuntime.agent.start('长命令挂起停止校验', '挂起停止校验')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(hungPromptCalls, 1)

  // Turn 1: standalone `stop` times out -> `ok: false` (`failed`):
  const rHung1 = multiTurnRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dHung1 = await multiTurnRequests.decide({
    requestId: rHung1,
    sessionId: 'main-b',
    plan: {
      goals: [{ goal: '停掉挂起任务', disposition: 'stop_task' }],
      actions: [{ kind: 'stop', taskId: hungTask.taskId }],
    },
  })
  assert.ok(dHung1.accepted)
  assert.deepEqual(dHung1.receipts.map(r => r.ok), [false], 'first unconfirmed stop fails')

  // Turn 2: retry `[stop, triage]` while native prompt is STILL hanging -> BOTH must still fail (`[false, false]`)!
  const rHung2 = multiTurnRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dHung2 = await multiTurnRequests.decide({
    requestId: rHung2,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '再次停止挂起任务', disposition: 'stop_task' },
        { goal: '冷却挂起任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: hungTask.taskId },
        { kind: 'triage', taskId: hungTask.taskId, stage: 'cooling', quote: '先停掉放一放' },
      ],
    },
  })
  assert.ok(dHung2.accepted)
  assert.deepEqual(dHung2.receipts.map(r => r.ok), [false, false], 'second stop + triage still fails while native prompt remains unsettled')
  assert.equal(store.get?.(hungTask.taskId)?.explicitStage, undefined)

  // Turn 3: `message` while native prompt is STILL hanging -> rejected immediately, ZERO new native prompt sent!
  const rHung3 = multiTurnRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dHung3 = await multiTurnRequests.decide({
    requestId: rHung3,
    sessionId: 'main-b',
    plan: {
      goals: [{ goal: '追问未结算任务', disposition: 'update_task' }],
      actions: [{ kind: 'message', taskId: hungTask.taskId, text: '未结算前绝不能发出新轮' }],
    },
  })
  assert.ok(dHung3.accepted)
  assert.deepEqual(dHung3.receipts.map(r => r.ok), [false], 'message is rejected while unconfirmed stop has not settled')
  assert.equal(hungPromptCalls, 1, 'no overlapping prompt sent onto hung native session')

  // Now let the late native prompt finally settle on DSH:
  resolveHungPrompt({ stopReason: 'cancelled' })
  await new Promise(resolve => setTimeout(resolve, 10))

  // Turn 4: `[stop, triage]` now succeeds (`[true, true]`), and `message` can cleanly start the next turn!
  const rHung4 = multiTurnRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dHung4 = await multiTurnRequests.decide({
    requestId: rHung4,
    sessionId: 'main-b',
    plan: {
      goals: [
        { goal: '确认停止', disposition: 'stop_task' },
        { goal: '冷却任务', disposition: 'triage_task' },
      ],
      actions: [
        { kind: 'stop', taskId: hungTask.taskId },
        { kind: 'triage', taskId: hungTask.taskId, stage: 'cooling', quote: '现在放一放' },
      ],
    },
  })
  assert.ok(dHung4.accepted)
  assert.deepEqual(dHung4.receipts.map(r => r.ok), [true, true], 'after native prompt settles, stop + triage succeeds')
  assert.equal(store.get?.(hungTask.taskId)?.explicitStage, 'cooling')

  const rHung5 = multiTurnRequests.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
  const dHung5 = await multiTurnRequests.decide({
    requestId: rHung5,
    sessionId: 'main-b',
    plan: {
      goals: [{ goal: '结算后续问', disposition: 'update_task' }],
      actions: [{ kind: 'message', taskId: hungTask.taskId, text: '结算后正常继续执行' }],
    },
  })
  assert.ok(dHung5.accepted)
  assert.deepEqual(dHung5.receipts.map(r => r.ok), [true], 'after native prompt settles, follow-up message starts cleanly')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(hungPromptCalls, 2)
  resolveHungPrompt({ stopReason: 'end_turn' })
  await new Promise(resolve => setTimeout(resolve, 10))
  multiTurnRuntime.dispose()
  multiTurnOps.dispose()

  // --- R6 P1 (both arrival orders) + P2: Settled native prompt takes precedence over slow cancel ACK and over endRun SQLite retry, with single agent.task_ended signal! ---
  {
    // Sub-case A: Native `prompt` settles BEFORE deadline while `cancel` RPC never ACKs (`cancel-ack-misses-deadline`):
    let resolvePromptA!: (val: { stopReason: 'end_turn' | 'cancelled' }) => void
    const opsA = createDshOperations({
      connection: () => ({
        prompt: () => new Promise(resolve => { resolvePromptA = resolve }),
        cancel: () => new Promise(() => {}), // cancel ACK never arrives!
      }),
      cancelPermissions: () => {},
      streamUpdate: () => {},
    })
    let rtARef: ReturnType<typeof createTaskRuntime> | null = null
    const signalsA: string[] = []
    const sigRouterA = createTaskSignals({
      signal: input => { signalsA.push(input.kind) },
      receive: ev => rtARef?.dsh.receive(ev),
    })
    const sessA = createDshTaskSessions({
      connection: () => ({ setSessionConfigOption: async () => ({ configOptions: [] }), closeSession: async () => ({}) }),
      acquire: { resume: async () => ({ configOptions: [] }), fresh: async () => ({ sessionId: 'r6-slow-cancel-ack', configOptions: [] }) },
      foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
      canResume: () => true,
      prepareFresh: () => {},
      operations: opsA,
      permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
      questions: { declineTask: () => {}, pendingOf: () => [] },
      steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
      emit: ev => { const te = taskEventOf(ev); if (te) sigRouterA.report(te) },
      describeError: err => err instanceof Error ? err.message : String(err),
      goneMessage: () => 'gone',
      stoppedMessage: () => 'stopped',
    })
    const rtA = createTaskRuntime({
      db: historyDb,
      store,
      current: () => convB,
      agentInfo: () => ({ mode: 'ready', model: 'mock' }),
      now: () => clock,
      apply: applyWithTx,
      agent: {
        startTask: opts => sessA.startTask(opts),
        promptTask: (id, txt, meta, imgs) => sessA.promptTask(id, txt, meta, imgs),
        steerTask: (id, txt, meta) => sessA.steerTask(id, txt, meta),
        resumeTask: req => sessA.resumeTask(req),
        cancelTask: (id, opts) => sessA.cancelTask(id, { ...opts, graceMs: 30 }),
        closeTask: id => sessA.closeTask(id),
      },
    })
    rtARef = rtA
    const reqsA = createRequestRuntime({
      store: requestStore,
      apply: applyWithTx,
      now: () => clock,
      tasks: {
        start: ({ title, brief, goal }) => rtA.agent.start(brief, title, undefined, undefined, goal),
        message: (taskId, text) => rtA.agent.message(taskId, text),
        stop: taskId => rtA.agent.stop(taskId),
        triage: (taskId, stage, _place, options) => rtA.agent.triage(taskId, stage, options),
      },
    })
    const startedA = await rtA.agent.start('慢取消回执但Prompt已结束', '慢取消回执')
    await new Promise(resolve => setTimeout(resolve, 5))
    const rA = reqsA.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const decidePromiseA = reqsA.decide({
      requestId: rA,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: startedA.taskId },
          { kind: 'triage', taskId: startedA.taskId, stage: 'cooling', quote: '先停掉放一放' },
        ],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    resolvePromptA({ stopReason: 'cancelled' })
    const dA = await decidePromiseA
    assert.ok(dA.accepted)
    assert.deepEqual(requestStore.actions(rA).map(a => a.status), ['done', 'done'], 'prompt settlement confirms stop + triage in requestStore even when cancel ACK never arrives')
    assert.equal(opsA.isStopUnconfirmed(startedA.taskId), false)
    assert.equal(store.get?.(startedA.taskId)?.explicitStage, 'cooling')
    const msgResA = await rtA.agent.message(startedA.taskId, '慢取消回执后正常续问')
    assert.equal(msgResA.delivered, 'next question')
    await new Promise(resolve => setTimeout(resolve, 5))
    resolvePromptA({ stopReason: 'end_turn' })
    await new Promise(resolve => setTimeout(resolve, 5))
    rtA.dispose()
    sessA.dispose()
    opsA.dispose()
  }
  {
    // Sub-case B: First `task.ended` SQLite write fails -> native `prompt` settles (`task_stop_settled`) ->
    // verify `stop + triage` BOTH inside the pre-retry window AND after the manual retry timer commits!
    let resolvePromptB!: (val: { stopReason: 'end_turn' | 'cancelled' }) => void
    const opsB = createDshOperations({
      connection: () => ({
        prompt: () => new Promise(resolve => { resolvePromptB = resolve }),
        cancel: async () => ({}),
      }),
      cancelPermissions: () => {},
      streamUpdate: () => {},
    })
    let rtBRef: ReturnType<typeof createTaskRuntime> | null = null
    const signalsB: string[] = []
    const sigRouterB = createTaskSignals({
      signal: input => { signalsB.push(input.kind) },
      receive: ev => rtBRef?.dsh.receive(ev),
    })
    const sessB = createDshTaskSessions({
      connection: () => ({ setSessionConfigOption: async () => ({ configOptions: [] }), closeSession: async () => ({}) }),
      acquire: { resume: async () => ({ configOptions: [] }), fresh: async () => ({ sessionId: 'r6-retry-tx', configOptions: [] }) },
      foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
      canResume: () => true,
      prepareFresh: () => {},
      operations: opsB,
      permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
      questions: { declineTask: () => {}, pendingOf: () => [] },
      steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
      emit: ev => { const te = taskEventOf(ev); if (te) sigRouterB.report(te) },
      describeError: err => err instanceof Error ? err.message : String(err),
      goneMessage: () => 'gone',
      stoppedMessage: () => 'stopped',
    })
    const manualTimers = new Map<number, () => void>()
    let nextTimerId = 1
    let failFirstTaskEnded = true
    const rtB = createTaskRuntime({
      db: historyDb,
      store,
      current: () => convB,
      agentInfo: () => ({ mode: 'ready', model: 'mock' }),
      now: () => clock,
      timers: {
        later: fn => {
          const id = nextTimerId++
          manualTimers.set(id, fn)
          return id
        },
        cancel: timer => { manualTimers.delete(timer as number) },
      },
      apply: (kind, data, write) => {
        if (kind === 'task.ended' && failFirstTaskEnded) {
          failFirstTaskEnded = false
          throw new Error('SQLITE_BUSY on first task.ended')
        }
        return applyWithTx(kind, data, write)
      },
      agent: {
        startTask: opts => sessB.startTask(opts),
        promptTask: (id, txt, meta, imgs) => sessB.promptTask(id, txt, meta, imgs),
        steerTask: (id, txt, meta) => sessB.steerTask(id, txt, meta),
        resumeTask: req => sessB.resumeTask(req),
        cancelTask: (id, opts) => sessB.cancelTask(id, { ...opts, graceMs: 15 }),
        closeTask: id => sessB.closeTask(id),
      },
    })
    rtBRef = rtB
    const reqsB = createRequestRuntime({
      store: requestStore,
      apply: applyWithTx,
      now: () => clock,
      tasks: {
        start: ({ title, brief, goal }) => rtB.agent.start(brief, title, undefined, undefined, goal),
        message: (taskId, text) => rtB.agent.message(taskId, text),
        stop: taskId => rtB.agent.stop(taskId),
        triage: (taskId, stage, _place, options) => rtB.agent.triage(taskId, stage, options),
      },
    })
    const startedB = await rtB.agent.start('结束重试先收到原生结算', '结束落盘重试')
    await new Promise(resolve => setTimeout(resolve, 5))
    const firstStopB = await rtB.agent.stop(startedB.taskId)
    assert.equal(firstStopB.confirmed, false, 'first stop timed out while first task.ended also hit SQLITE_BUSY')
    assert.equal(manualTimers.size, 1, 'endRun retry scheduled deterministically')

    // Native prompt settles BEFORE the manual `endRun` retry timer fires:
    resolvePromptB({ stopReason: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(signalsB, ['agent.task_ended'], 'task_stop_settled writes zero duplicate agent.task_ended signals')

    // Inside the pre-retry window (native prompt settled, `task.ended` not yet committed), `stop + triage` ALREADY succeeds:
    const rWindow = reqsB.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const dWindow = await reqsB.decide({
      requestId: rWindow,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: startedB.taskId },
          { kind: 'triage', taskId: startedB.taskId, stage: 'cooling', quote: '现在停掉放一放' },
        ],
      },
    })
    assert.ok(dWindow.accepted)
    assert.deepEqual(requestStore.actions(rWindow).map(a => a.status), ['done', 'done'], 'pre-retry window allows confirmed stop + triage')

    // Flush the manual `endRun` retry timer:
    for (const [id, fn] of [...manualTimers.entries()]) {
      manualTimers.delete(id)
      fn()
    }
    assert.equal(store.get?.(startedB.taskId)?.status, 'stopped')
    assert.equal(store.get?.(startedB.taskId)?.explicitStage, 'cooling')

    // After `endRun` retry committed: `stop + triage` AND `message` continue to succeed!
    const rB = reqsB.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const dB = await reqsB.decide({
      requestId: rB,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: startedB.taskId },
          { kind: 'triage', taskId: startedB.taskId, stage: 'cooling', quote: '现在停掉放一放' },
        ],
      },
    })
    assert.ok(dB.accepted)
    assert.deepEqual(requestStore.actions(rB).map(a => a.status), ['done', 'done'], 'endRun retry does not re-mark settled stop as unconfirmed')
    const msgResB = await rtB.agent.message(startedB.taskId, '落盘重试结算后正常续问')
    assert.equal(msgResB.delivered, 'next question')
    await new Promise(resolve => setTimeout(resolve, 5))
    resolvePromptB({ stopReason: 'end_turn' })
    await new Promise(resolve => setTimeout(resolve, 5))
    rtB.dispose()
    sessB.dispose()
    opsB.dispose()
  }
  {
    // Sub-case C (R7 P1): Host settles cancelled turn with terminal `HostRpcError(..., { settled: true })` (both before and after graceMs)
    // -> confirmed stop, triage & follow-up succeed; whereas non-settled RPC/transport error keeps unconfirmed guard!
    let rejectPromptC!: (err: Error) => void
    let resolvePromptC!: (val: { stopReason: 'end_turn' | 'cancelled' }) => void
    const opsC = createDshOperations({
      connection: () => ({
        prompt: () => new Promise((resolve, reject) => {
          resolvePromptC = resolve
          rejectPromptC = reject
        }),
        cancel: async () => ({}),
      }),
      cancelPermissions: () => {},
      streamUpdate: () => {},
    })
    let rtCRef: ReturnType<typeof createTaskRuntime> | null = null
    let freshCounterC = 1
    const sessC = createDshTaskSessions({
      connection: () => ({ setSessionConfigOption: async () => ({ configOptions: [] }), closeSession: async () => ({}) }),
      acquire: { resume: async () => ({ configOptions: [] }), fresh: async () => ({ sessionId: `r7-host-err-${freshCounterC++}`, configOptions: [] }) },
      foreground: () => ({ sessionId: 'fg-1', cwd: '/workspace/repo-b', config: [] }),
      canResume: () => true,
      prepareFresh: () => {},
      operations: opsC,
      permissions: { pendingFor: () => [], waitingSessions: () => new Set() },
      questions: { declineTask: () => {}, pendingOf: () => [] },
      steer: async () => ({ ok: false, reason: 'idle', delivery: 'not-sent' }),
      emit: ev => rtCRef?.dsh.receive(ev),
      describeError: err => err instanceof Error ? err.message : String(err),
      goneMessage: () => 'gone',
      stoppedMessage: () => 'stopped',
    })
    const rtC = createTaskRuntime({
      db: historyDb,
      store,
      current: () => convB,
      agentInfo: () => ({ mode: 'ready', model: 'mock' }),
      now: () => clock,
      apply: applyWithTx,
      agent: {
        startTask: opts => sessC.startTask(opts),
        promptTask: (id, txt, meta, imgs) => sessC.promptTask(id, txt, meta, imgs),
        steerTask: (id, txt, meta) => sessC.steerTask(id, txt, meta),
        resumeTask: req => sessC.resumeTask(req),
        cancelTask: (id, opts) => sessC.cancelTask(id, { ...opts, graceMs: 25 }),
        closeTask: id => sessC.closeTask(id),
      },
    })
    rtCRef = rtC
    const reqsC = createRequestRuntime({
      store: requestStore,
      apply: applyWithTx,
      now: () => clock,
      tasks: {
        start: ({ title, brief, goal }) => rtC.agent.start(brief, title, undefined, undefined, goal),
        message: (taskId, text) => rtC.agent.message(taskId, text),
        stop: taskId => rtC.agent.stop(taskId),
        triage: (taskId, stage, _place, options) => rtC.agent.triage(taskId, stage, options),
      },
    })

    // C1: Host rejects with settled `HostRpcError(..., { settled: true })` BEFORE deadline -> `stop + triage` succeeds immediately!
    const tC1 = await rtC.agent.start('宿主错误终态结算C1', '终态错误C1')
    await new Promise(resolve => setTimeout(resolve, 5))
    const rC1 = reqsC.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const dC1Promise = reqsC.decide({
      requestId: rC1,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: tC1.taskId },
          { kind: 'triage', taskId: tC1.taskId, stage: 'cooling', quote: '停掉放一放' },
        ],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    rejectPromptC(new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'turn failed: model upstream 500', { settled: true }))
    const dC1 = await dC1Promise
    assert.ok(dC1.accepted)
    assert.deepEqual(requestStore.actions(rC1).map(a => a.status), ['done', 'done'], 'host-settled error confirms stop + triage')
    const msgC1 = await rtC.agent.message(tC1.taskId, '宿主终态错误后正常续问')
    assert.equal(msgC1.delivered, 'next question')
    await new Promise(resolve => setTimeout(resolve, 5))
    resolvePromptC({ stopReason: 'end_turn' })
    await new Promise(resolve => setTimeout(resolve, 5))

    // C2: First stop times out, THEN host rejects with settled `HostRpcError(..., { settled: true })` -> unlocks `stop + triage` & `message`!
    const tC2 = await rtC.agent.start('宿主晚到终态错误C2', '晚到终态错误C2')
    await new Promise(resolve => setTimeout(resolve, 5))
    const firstStopC2 = await rtC.agent.stop(tC2.taskId)
    assert.equal(firstStopC2.confirmed, false)
    rejectPromptC(new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'turn output delivery failed: stream error', { settled: true }))
    await new Promise(resolve => setTimeout(resolve, 5))
    const rC2 = reqsC.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const dC2 = await reqsC.decide({
      requestId: rC2,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: tC2.taskId },
          { kind: 'triage', taskId: tC2.taskId, stage: 'cooling', quote: '停掉放一放' },
        ],
      },
    })
    assert.ok(dC2.accepted)
    assert.deepEqual(requestStore.actions(rC2).map(a => a.status), ['done', 'done'], 'late host-settled error clears unconfirmed stop')

    // C3: Non-settled `HostRpcError` (without `{ settled: true }`) keeps unconfirmed guard intact!
    const tC3 = await rtC.agent.start('未知RPC错误保留防护C3', '未知RPC错误C3')
    await new Promise(resolve => setTimeout(resolve, 5))
    const rC3 = reqsC.receive({ sessionId: 'main-b', conversationId: convB.id, cwd: '/workspace/repo-b', kind: 'prompt' })
    const dC3Promise = reqsC.decide({
      requestId: rC3,
      sessionId: 'main-b',
      plan: {
        goals: [
          { goal: '停止任务', disposition: 'stop_task' },
          { goal: '冷却任务', disposition: 'triage_task' },
        ],
        actions: [
          { kind: 'stop', taskId: tC3.taskId },
          { kind: 'triage', taskId: tC3.taskId, stage: 'cooling', quote: '停掉放一放' },
        ],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    rejectPromptC(new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'Host plugin is closing'))
    const dC3 = await dC3Promise
    assert.ok(dC3.accepted)
    assert.deepEqual(requestStore.actions(rC3).map(a => a.status), ['failed', 'failed'], 'unsettled RPC error preserves unconfirmed stop guard')
    await assert.rejects(() => rtC.agent.message(tC3.taskId, '未确认停止不得续问'))

    rtC.dispose()
    sessC.dispose()
    opsC.dispose()
  }

  // --- R4 P1 #3 + R5 P1 #2: Cold start with 500 archived artifact tasks (~156 KB each, ~78 MB SQLite history) + worktree-only cooling retention ---
  const coldDb = new DatabaseSync(':memory:')
  coldDb.exec(APP_DB_PRAGMAS)
  const coldHistory = openHistoryDb({ db: coldDb })
  const coldStore = createTaskStore({ db: coldDb })
  const coldMain = coldHistory.save(
    coldHistory.create({ sessionId: 'cold-main', mode: 'ready', model: 'mock', cwd: '/workspace/cold' }),
    [{ role: 'user', text: 'cold start', receipt: null }],
  )
  const hundredKbReply = '归档长会话正文片段_'.repeat(5_600) // ~156.8 KB UTF-8
  assert.ok(Buffer.byteLength(hundredKbReply, 'utf8') >= 150_000)
  for (let i = 0; i < KEEP_ARCHIVED_ARTIFACTS; i++) {
    const taskId = `cc${String(i).padStart(6, '0')}-1111-4222-8333-444455556666`
    const seg = coldHistory.save(
      coldHistory.create({ sessionId: taskId, mode: 'ready', model: 'mock', cwd: '/workspace/cold', parentId: coldMain.id }),
      [
        { role: 'user', text: `执行归档任务 #${i}`, receipt: null },
        { role: 'assistant', text: `${hundredKbReply}_${i}`, receipt: null },
      ],
    )
    const tAt = clock - 30 * 86_400_000 + i * 1_000
    coldStore.add({
      id: taskId,
      segmentId: seg.id,
      title: `年度归档工程 #${i}`,
      goal: `完成模块 #${i} 的全量重构与验证`,
      words: `执行归档任务 #${i}`,
      keep: 0,
      runStart: 0,
      next: coldMain.id,
      cwd: '/workspace/cold',
      startedAt: tAt,
      endedAt: tAt + 500,
      lastTouchAt: tAt + 500,
      status: 'done',
      explicitStage: 'archived',
      hasFileWrites: true,
      resultPreview: hundredKbReply.slice(0, ARCHIVED_PREVIEW_CHARS),
      resultTruncated: true,
    })
  }
  // R5 P1 #2: Add a worktree-only task (`hasFileWrites: undefined`, `worktrees: [...]`) idle for 15 days (in `cooling`, < 21d archive threshold):
  const wtCoolingId = 'dd000000-1111-4222-8333-444455556666'
  const wtCoolingPreview = '工作树冷却期完整预览_'.repeat(40) // 440 chars (> 300)
  const wtCoolingSeg = coldHistory.save(
    coldHistory.create({ sessionId: wtCoolingId, mode: 'ready', model: 'mock', cwd: '/workspace/cold', parentId: coldMain.id }),
    [{ role: 'user', text: '仅命令行提交工作树', receipt: null }, { role: 'assistant', text: wtCoolingPreview, receipt: null }],
  )
  const fifteenDaysAgo = clock - 15 * 86_400_000
  coldStore.add({
    id: wtCoolingId,
    segmentId: wtCoolingSeg.id,
    title: '仅工作树提交任务',
    goal: '在隔离工作树用 git commit 提交修复',
    words: '仅命令行提交工作树',
    keep: 0,
    runStart: 0,
    next: coldMain.id,
    cwd: '/workspace/cold',
    startedAt: fifteenDaysAgo,
    endedAt: fifteenDaysAgo + 500,
    lastTouchAt: fifteenDaysAgo + 500,
    status: 'done',
    worktrees: [{ worktreePath: '/workspace/cold/.agents/worktrees/wt-only', branch: 'viva/wt-only' }],
    resultPreview: wtCoolingPreview,
  })

  const coldPushes: unknown[] = []
  const coldRuntime = createTaskRuntime({
    db: coldHistory,
    store: coldStore,
    current: () => coldMain,
    agentInfo: () => ({ mode: 'ready', model: 'mock' }),
    now: () => clock,
    publish: push => coldPushes.push(push),
    agent: {
      startTask: async () => ({ ok: true, taskId: 'cold-extra' }),
      promptTask: () => {},
      steerTask: async () => ({ ok: true }),
      resumeTask: async () => ({ ok: true }),
      cancelTask: async () => ({ ok: true, confirmed: true }),
      closeTask: async () => {},
    },
  })
  const coldFinished = coldRuntime.window.finished()
  assert.equal(coldFinished.length, 1 + WINDOW_ARCHIVED_LIMIT, 'cold start restores 1 cooling worktree task + WINDOW_ARCHIVED_LIMIT archived tasks')
  assert.ok(Buffer.byteLength(JSON.stringify(coldFinished), 'utf8') < 2_000_000, '500 × 156 KB (~78 MB) archived tasks serialize to ~1.6 MB instead of 78 MB')
  assert.equal(coldFinished[1]?.messages.at(-1)?.text, `${hundredKbReply}_${KEEP_ARCHIVED_ARTIFACTS - 1}`, 'restored archived tasks retain genuine un-truncated messages')

  // Trigger `pruneStoredTasks` via ending a zero-artifact Q&A task, and verify:
  // 1) 15-day worktree-only cooling task keeps its full 440-char preview;
  // 2) ALL 500 archived artifact tasks survive (oldest `cc000000` is NOT prematurely evicted)!
  const pruneTrigger = await coldRuntime.agent.start('纯问答触发裁剪', '纯问答触发')
  coldRuntime.dsh.receive({ type: 'task_end', taskId: pruneTrigger.taskId, stopReason: 'end_turn' })
  assert.equal(coldStore.get?.(wtCoolingId)?.resultPreview, wtCoolingPreview, '15-day worktree-only cooling task preview is NOT truncated early')
  const oldestArchId = 'cc000000-1111-4222-8333-444455556666'
  assert.ok(coldStore.get?.(oldestArchId), 'oldest of 500 archived artifact tasks is NOT evicted by cooling worktree task')
  const coldSearch = coldRuntime.agent.query({ op: 'list', query: '模块 #0 ' }, { kind: 'main', cwd: '/workspace/cold' })
  assert.ok(coldSearch.tasks.some(t => t.taskId === oldestArchId))
  const coldFullOut = coldRuntime.agent.query({ op: 'get', taskId: oldestArchId.slice(0, 8), includeOutput: true }, { kind: 'main', cwd: '/workspace/cold' })
  assert.equal((coldFullOut.task.resultPreview ?? '').startsWith(hundredKbReply.slice(0, 1_000)), true)
  assert.equal(coldFullOut.task.outputTotalChars, `${hundredKbReply}_0`.length)

  await coldRuntime.agent.message(oldestArchId.slice(0, 8), '重新唤醒最早的归档任务')
  const revivedSnap = [...coldPushes].reverse().find(
    (item): item is { type: 'task_snapshot', snapshot: { taskId: string, opening?: { task?: { id: string }, words: string } } } =>
      Boolean(item && typeof item === 'object' && (item as { type?: unknown }).type === 'task_snapshot' && (item as { taskId?: unknown }).taskId === oldestArchId),
  )
  assert.equal(revivedSnap?.snapshot.opening?.task?.id, oldestArchId, 'revived out-of-window archived task carries opening.task so window mounts it cleanly')
  coldRuntime.dsh.receive({ type: 'task_end', taskId: oldestArchId, stopReason: 'end_turn' })
  await coldRuntime.window.close('cc000001-1111-4222-8333-444455556666')
  assert.equal(coldStore.get?.('cc000001-1111-4222-8333-444455556666'), null, 'out-of-window archived task can still be closed cleanly')
  coldRuntime.dispose()
  coldDb.close()

  runtime.dispose()
  rawDb.close()
})
