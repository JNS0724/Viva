import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Step } from '../plugins/trace/lib/steps.ts'
import { stepsFrom } from '../plugins/trace/lib/steps.ts'
import { createTaskRegistry, parseTaskQuery } from '../src/backend/task-registry.ts'
import { createTaskRuntime } from '../src/backend/task-runtime.ts'
import { createTaskStore } from '../src/backend/task-store.ts'
import { openTraceDb } from '../plugins/trace/lib/store.ts'
import { openIndependentHistory as openHistoryDb } from './fixtures/independent-history.ts'
import { DatabaseSync } from 'node:sqlite'

test('get_session_state folds todos, worktrees, modified files, draft preview, and interrupted step without leaking raw payloads', () => {
  const hugeContent = 'SECRET_PAYLOAD_'.repeat(500)
  const steps: Step[] = [
    { seq: 1, at: 101, kind: 'thought', text: '内部推理草稿不应混入步骤列表' },
    {
      seq: 2, at: 102, kind: 'tool', callId: 'c1', name: 'prepare_worktree',
      args: { repo: '.', name: 'fix-auth' }, status: 'completed',
      result: { content: [{ type: 'text', text: JSON.stringify({ worktreePath: '/work/.agents/worktrees/fix-auth', branch: 'viva/fix-auth', baseCommit: 'abc', repositoryRoot: '/work', reused: false }) }] },
    },
    {
      seq: 3, at: 103, kind: 'tool', callId: 'c2', name: 'todo_write',
      args: {
        todos: [
          { content: '定位鉴权逻辑', status: 'completed' },
          { content: '修改 token 刷新并跑测试', status: 'in_progress' },
          { content: '提交隔离分支', status: 'pending' },
        ],
      },
      status: 'completed',
    },
    {
      seq: 4, at: 104, kind: 'tool', callId: 'c3', name: 'write',
      args: { file_path: '/work/.agents/worktrees/fix-auth/src/auth.ts', content: hugeContent },
      status: 'completed',
    },
    {
      seq: 5, at: 105, kind: 'tool', callId: 'c4', name: 'edit',
      args: { file_path: '/work/.agents/worktrees/fix-auth/src/missing.ts', old_str: 'a', new_str: 'b' },
      status: 'failed',
      result: { error: { message: 'old_str not found in file' } },
    },
    {
      seq: 6, at: 106, kind: 'tool', callId: 'c5', name: 'bash',
      args: { command: 'npm test', description: '运行单元测试' },
      status: 'in_progress',
    },
  ]

  let readOutputCalls = 0
  const registry = createTaskRegistry({
    now: () => 500,
    readSteps: (id) => (id === 'task-1' ? steps : []),
    readOutput: () => { readOutputCalls += 1; return null },
  })
  registry.put({ id: 'task-1', title: '修复鉴权刷新', cwd: '/work', startedAt: 100, resultPreview: '已经改完 auth.ts，正在跑单测……' }, true)

  const state = registry.query({ op: 'state', sessionId: 'task-1' }, { kind: 'main' })
  assert.equal(readOutputCalls, 0, 'op=state uses live/restored resultPreview without reading full segment output')
  assert.equal(state.session.sessionId, 'task-1')
  assert.equal(state.session.status, 'interrupted')
  assert.equal(state.checkpoint.activeAction, null)
  assert.deepEqual(state.checkpoint.interruptedStep, {
    seq: 6,
    tool: 'bash',
    summary: '运行单元测试 (npm test)',
    status: 'interrupted',
  })
  assert.equal(state.checkpoint.draftPreview, '已经改完 auth.ts，正在跑单测……')
  assert.deepEqual(state.todos, [
    { content: '定位鉴权逻辑', status: 'completed' },
    { content: '修改 token 刷新并跑测试', status: 'in_progress' },
    { content: '提交隔离分支', status: 'pending' },
  ])
  assert.deepEqual(state.worktrees, [
    { worktreePath: '/work/.agents/worktrees/fix-auth', branch: 'viva/fix-auth', repo: '.' },
  ])
  assert.deepEqual(state.modifiedFiles, ['/work/.agents/worktrees/fix-auth/src/auth.ts'], 'failed edits are excluded from modifiedFiles')
  assert.equal(state.steps.totalSteps, 5, 'thought steps are omitted from V1 tool trail')
  assert.equal(state.steps.items.at(-1)?.status, 'interrupted')
  assert.equal(state.steps.items.find(item => item.seq === 5)?.error, 'old_str not found in file')
  assert.equal(JSON.stringify(state).includes('SECRET_PAYLOAD_'), false, 'raw file content is never leaked into session state')
})

test('get_session_state distinguishes prior crashed run steps from current live run steps and paginates backward', () => {
  let now = 100
  const steps: Step[] = [
    { seq: 2, at: 120, kind: 'tool', callId: 'old-c', name: 'bash', args: { command: 'sleep 10' }, status: 'in_progress' },
    { seq: 5, at: 510, kind: 'tool', callId: 'r2-1', name: 'read', args: { file_path: 'a.ts' }, status: 'completed' },
    { seq: 7, at: 520, kind: 'tool', callId: 'r2-2', name: 'read', args: { file_path: 'b.ts' }, status: 'completed' },
    { seq: 9, at: 530, kind: 'tool', callId: 'r2-3', name: 'bash', args: { command: 'npm run build' }, status: 'in_progress' },
  ]
  const registry = createTaskRegistry({ now: () => now, readSteps: () => steps })
  registry.put({ id: 't-resume', title: '续跑任务', cwd: '/work', startedAt: 100 }, true)
  now = 500
  registry.restart('t-resume', 'run-2')
  registry.receive({ type: 'task_update', taskId: 't-resume', update: { sessionUpdate: 'tool_call', toolCallId: 'r2-3', title: '执行构建', status: 'in_progress' } })

  const tail = registry.query({ op: 'state', sessionId: 't-resume', limit: 2 }, { kind: 'main' })
  assert.equal(tail.session.status, 'running')
  assert.equal(tail.checkpoint.activeAction, '执行构建')
  assert.equal(tail.checkpoint.interruptedStep, undefined)
  assert.equal(tail.steps.totalSteps, 4)
  assert.equal(tail.steps.nextBeforeSeq, 7)
  assert.deepEqual(tail.steps.items.map(item => [item.seq, item.status]), [[7, 'completed'], [9, 'in_progress']])

  const earlier = registry.query({ op: 'state', sessionId: 't-resume', limit: 2, beforeSeq: tail.steps.nextBeforeSeq! }, { kind: 'main' })
  assert.equal(earlier.steps.nextBeforeSeq, null)
  assert.deepEqual(earlier.steps.items.map(item => [item.seq, item.status]), [
    [2, 'interrupted'],
    [5, 'completed'],
  ], 'unsettled step from prior run stays marked interrupted after resume')

  // Stopping the second run marks its active step as stopped rather than interrupted.
  now = 550
  registry.receive({ type: 'task_end', taskId: 't-resume', stopReason: 'cancelled' })
  const stopped = registry.query({ op: 'state', sessionId: 't-resume' }, { kind: 'main' })
  assert.equal(stopped.session.status, 'stopped')
  assert.equal(stopped.checkpoint.interruptedStep?.seq, 9)
  assert.equal(stopped.checkpoint.interruptedStep?.status, 'stopped')
})

test('TaskRuntime wires pending permission title, scope isolation, and parseTaskQuery validation for op=state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-state-'))
  const historyDb = openHistoryDb({ file: path.join(dir, 'history.db') })
  const appDb = new DatabaseSync(path.join(dir, 'app.db'))
  t.after(() => { historyDb.close(); appDb.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  const main = historyDb.create({ sessionId: 'main', cwd: '/repo-a' })
  let pendingPermissions: unknown[] = []
  const runtime = createTaskRuntime({
    db: historyDb,
    store: createTaskStore({ db: appDb }),
    current: () => main,
    agentInfo: () => ({}),
    waitsOf: (id) => (id === 'bg-1' ? { permissions: pendingPermissions, questions: [] } : { permissions: [], questions: [] }),
    stepsOf: (id) => (id === 'bg-1' ? [{ seq: 1, at: Date.now(), kind: 'tool', callId: 'c1', name: 'glob', args: { pattern: '*.ts' }, status: 'completed' }] : []),
    agent: {
      startTask: async () => ({ ok: true, taskId: 'bg-1' }),
      promptTask: () => {},
      steerTask: async () => ({ ok: true }),
      resumeTask: async () => ({ ok: true }),
      cancelTask: () => {},
      closeTask: () => {},
    },
  })

  await runtime.agent.start('检查目录并执行脚本', '检查脚本')
  runtime.dsh.receive({ type: 'task_update', taskId: 'bg-1', update: { sessionUpdate: 'tool_call', toolCallId: 'c-parallel', title: '并行读取配置', status: 'in_progress' } })
  pendingPermissions = [{ requestId: 'perm-1', toolCall: { toolCallId: 'c2', title: '运行 deploy.sh' } }]
  runtime.dsh.receive({ type: 'permission', taskId: 'bg-1', requestId: 'perm-1', sessionId: 'bg-1', toolCall: { toolCallId: 'c2', title: '运行 deploy.sh' }, options: [] })

  const parsed = parseTaskQuery({ op: 'state', sessionId: ' bg-1 ', limit: 999 })
  assert.deepEqual(parsed, { op: 'state', sessionId: 'bg-1', limit: 50 })

  const state = runtime.agent.query(parsed, { kind: 'main', cwd: '/repo-b' })
  assert.ok('session' in state)
  assert.equal(state.session.waitingFor, 'permission')
  assert.equal(state.checkpoint.activeAction, '运行 deploy.sh', 'pending permission title takes precedence over parallel tool title')
  assert.equal(JSON.stringify(state).includes('perm-1'), false, 'permission requestId is never exposed to the agent')

  // Self-scope allowed; cross-task and unknown sessionIds rejected.
  assert.ok('session' in runtime.agent.query(parsed, { taskId: 'bg-1' }))
  assert.throws(() => runtime.agent.query(parsed, { taskId: 'bg-other' }), /不存在/)
  assert.throws(() => runtime.agent.query({ op: 'state', sessionId: 'non-task-session' }, { kind: 'main' }), /不存在/)

  for (const invalid of [
    { op: 'state' },
    { op: 'state', sessionId: '   ' },
    { op: 'state', sessionId: 'bg-1', limit: 0 },
    { op: 'state', sessionId: 'bg-1', beforeSeq: -1 },
    { op: 'state', sessionId: 'bg-1', beforeSeq: 1.5 },
  ]) {
    assert.throws(() => parseTaskQuery(invalid))
  }
})

test('get_session_state keeps diagnostic errors & MCP summaries while blocking failed file-read leaks, enforcing channel bounds, and preserving >500-step aggregations & relaunched run boundaries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-bounds-'))
  const historyDb = openHistoryDb({ file: path.join(dir, 'history.db') })
  const appDb = new DatabaseSync(path.join(dir, 'app.db'))
  const traceDb = openTraceDb({ file: path.join(dir, 'trace.db') })
  t.after(() => { traceDb.close(); historyDb.close(); appDb.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  // 1. SQLite toolStepsOf strips huge write/edit bodies, excludes failed read content, and preserves bash/MCP diagnostics.
  traceDb.recordSteps('bg-safe', [
    { seq: 1, at: 110, kind: 'thought', text: 'PRIVATE_REASONING_TEXT' },
    {
      seq: 2, at: 120, kind: 'tool', callId: 'c1', name: 'write',
      args: { file_path: '/repo/out.ts', content: 'HUGE_FILE_BODY_'.repeat(5_000) },
      status: 'completed',
      result: { content: [{ type: 'text', text: 'RAW_WRITE_STDOUT_'.repeat(2_000) }] },
    },
    {
      seq: 3, at: 130, kind: 'tool', callId: 'c2', name: 'read',
      args: { file_path: '/repo/.env' },
      status: 'failed',
      result: { content: [{ type: 'text', text: 'API_KEY=sk-secret-value-12345' }] },
    },
    {
      seq: 4, at: 140, kind: 'tool', callId: 'c3', name: 'bash',
      args: { command: 'npm test', description: '跑单测' },
      status: 'failed',
      result: { content: [{ type: 'text', text: 'Error: tsc failed at src/index.ts:42' }] },
    },
    {
      seq: 5, at: 145, kind: 'tool', callId: 'c4', name: 'mcp_jira_search',
      args: { project: 'VIVA', query: 'login timeout' },
      status: 'failed',
      result: { content: [{ type: 'text', text: '401 token expired' }] },
    },
    {
      seq: 6, at: 150, kind: 'tool', callId: 'c5', name: 'todo_write',
      args: { todos: [{ content: '已完成计划', status: 'completed' }] },
      status: 'completed',
    },
    {
      seq: 7, at: 160, kind: 'tool', callId: 'c6', name: 'todo_write',
      args: { todos: [{ content: '失败写入不应覆盖计划', status: 'in_progress' }] },
      status: 'failed',
    },
  ])

  const boundedWindow = traceDb.toolStepsOf('bg-safe')
  assert.equal(boundedWindow.totalSteps, 6, 'thought rows are excluded in SQLite')
  assert.equal(boundedWindow.pageSteps.length, 6)
  assert.equal(JSON.stringify(boundedWindow).includes('HUGE_FILE_BODY_'), false, 'large write body stripped in SQLite')
  assert.equal(JSON.stringify(boundedWindow).includes('API_KEY='), false, 'failed read content stripped in SQLite')

  const registry = createTaskRegistry({
    now: () => 200,
    readSteps: (id, options) => traceDb.toolStepsOf(id, options),
  })
  registry.put({ id: 'bg-safe', title: '诊断与边界校验', cwd: '/repo', startedAt: 100, resultPreview: '内存草稿预览，无需读盘' }, true)
  const safeState = registry.query({ op: 'state', sessionId: 'bg-safe' }, { kind: 'main' })
  const serializedSafe = JSON.stringify(safeState)
  assert.equal(serializedSafe.includes('API_KEY='), false, 'failed read content never enters session state')
  assert.equal(safeState.steps.items.find(item => item.seq === 4)?.error, 'Error: tsc failed at src/index.ts:42', 'bash failure output preserved')
  assert.equal(safeState.steps.items.find(item => item.seq === 5)?.summary, 'project=VIVA, query=login timeout', 'MCP brief args preserved')
  assert.equal(safeState.steps.items.find(item => item.seq === 5)?.error, '401 token expired', 'MCP failure diagnostic preserved')
  assert.deepEqual(safeState.todos, [{ content: '已完成计划', status: 'completed' }], 'failed todo_write does not overwrite todos')
  assert.equal(safeState.checkpoint.draftPreview, '内存草稿预览，无需读盘')

  // Clearing todos explicitly with [] keeps an empty array, and >6,000 tool steps paginate in SQLite without full-session deserialization.
  traceDb.recordSteps('bg-long', [
    {
      seq: 1, at: 100, kind: 'tool', callId: 'wt-early', name: 'prepare_worktree',
      args: { repo: '.' }, status: 'completed',
      result: { content: JSON.stringify({ worktreePath: '/work/early-wt', branch: 'viva/early' }) },
    },
    {
      seq: 2, at: 101, kind: 'tool', callId: 'todo-clear', name: 'todo_write',
      args: { todos: [] }, status: 'completed',
    },
    ...Array.from({ length: 5500 }, (_, idx): Step => ({
      seq: idx + 3, at: 102 + idx, kind: 'tool', callId: `g-${idx}`, name: 'glob', args: { pattern: '*.ts' }, status: 'completed',
    })),
    {
      seq: 5503, at: 5603, kind: 'tool', callId: 'tail-hang', name: 'bash',
      args: { command: 'npm run smoke', description: '末尾中断步骤' }, status: 'in_progress',
    },
  ])
  const pagedWindow = traceDb.toolStepsOf('bg-long', { limit: 15, startedAt: 100 })
  assert.equal(pagedWindow.pageSteps.length, 15, 'SQLite query only deserializes the requested page')
  assert.equal(pagedWindow.hasEarlier, true)
  const longReg = createTaskRegistry({ now: () => 6000, readSteps: (id, options) => traceDb.toolStepsOf(id, options) })
  longReg.put({ id: 'bg-long', title: '长步骤任务', startedAt: 100 }, true)
  const longState = longReg.query({ op: 'state', sessionId: 'bg-long', limit: 15 }, { kind: 'main' })
  assert.equal(longState.steps.totalSteps, 5503)
  assert.equal(longState.steps.items.length, 15)
  assert.equal(longState.steps.nextBeforeSeq, 5489)
  assert.deepEqual(longState.worktrees, [{ worktreePath: '/work/early-wt', branch: 'viva/early', repo: '.' }])
  assert.deepEqual(longState.todos, [])
  assert.equal(longState.checkpoint.interruptedStep?.seq, 5503)

  // Paging back to earlier steps still preserves the latest interruptedStep and artifacts.
  const earlierPage = longReg.query({ op: 'state', sessionId: 'bg-long', limit: 10, beforeSeq: 20 }, { kind: 'main' })
  assert.deepEqual(earlierPage.steps.items.map(item => item.seq), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(earlierPage.steps.nextBeforeSeq, 10)
  assert.equal(earlierPage.checkpoint.interruptedStep?.seq, 5503, 'checkpoint stays anchored on latest unsettled step while paging back')

  // 2. Wire bound: many worktrees, long paths, and 50 steps stay strictly below the 40,000-char tasks channel cap.
  const bloatedSteps: Step[] = Array.from({ length: 60 }, (_, idx) => (idx < 15
    ? {
        seq: idx + 1, at: 110 + idx, kind: 'tool', callId: `wt-${idx}`, name: 'prepare_worktree',
        args: { repo: 'repo-' + 'r'.repeat(300) }, status: 'completed',
        result: { content: JSON.stringify({ worktreePath: `/work/${idx}/` + 'p'.repeat(300), branch: `branch-${idx}-` + 'b'.repeat(300) }) },
      }
    : {
        seq: idx + 1, at: 110 + idx, kind: 'tool', callId: `wr-${idx}`, name: 'write',
        args: { file_path: `/work/file-${idx}-` + 'f'.repeat(300) + '.ts' }, status: 'completed',
      }))
  const bloatedReg = createTaskRegistry({ now: () => 300, readSteps: () => bloatedSteps })
  bloatedReg.put({ id: 'bg-bloated', title: '超长聚合', startedAt: 100, resultPreview: 'D'.repeat(2000) }, true)
  const bloatedJson = JSON.stringify(bloatedReg.query({ op: 'state', sessionId: 'bg-bloated', limit: 50 }, { kind: 'main' }))
  assert.ok(bloatedJson.length <= 38_000, `expected <= 38000 chars, got ${bloatedJson.length}`)

  // 3. Relaunch after a second run keeps run-2 startedAt so run-1 unsettled steps never resurrect as checkpoint.
  let now = 100
  const main = historyDb.create({ sessionId: 'main-r', cwd: '/repo' })
  const makeRuntime = () => createTaskRuntime({
    db: historyDb,
    store: createTaskStore({ db: appDb }),
    current: () => main,
    agentInfo: () => ({}),
    now: () => now,
    stepsOf: () => [
      { seq: 1, at: 120, kind: 'tool', callId: 'old-step', name: 'bash', args: { command: 'old' }, status: 'in_progress' },
      { seq: 2, at: 520, kind: 'tool', callId: 'new-done', name: 'read', args: { file_path: 'new.ts' }, status: 'completed' },
    ],
    agent: {
      startTask: async () => ({ ok: true, taskId: 'bg-relaunch' }),
      promptTask: () => {},
      steerTask: async () => ({ ok: true }),
      resumeTask: async () => ({ ok: true }),
      cancelTask: () => {},
      closeTask: () => {},
    },
  })
  const rt1 = makeRuntime()
  await rt1.agent.start('第一轮任务', '多轮续跑')
  now = 200
  rt1.dsh.receive({ type: 'task_end', taskId: 'bg-relaunch', stopReason: 'end_turn', message: '第一轮完成' })
  now = 500
  await rt1.agent.message('bg-relaunch', '开始第二轮')
  rt1.dispose()

  now = 600
  const rt2 = makeRuntime()
  t.after(() => rt2.dispose())
  const relaunchedState = rt2.agent.query({ op: 'state', sessionId: 'bg-relaunch' }, { kind: 'main' })
  assert.ok('session' in relaunchedState)
  assert.equal(relaunchedState.session.startedAt, 500, 'persisted startedAt reflects second run after relaunch')
  assert.equal(relaunchedState.checkpoint.interruptedStep, undefined, 'old run-1 unsettled step does not become run-2 checkpoint')
})

test('get_session_state handles DSH cancellation codes, native edit stripping, apply_patch partial/huge commits, and JSON-escape wire bounds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-round2-'))
  const traceDb = openTraceDb({ file: path.join(dir, 'trace.db') })
  t.after(() => { traceDb.close(); fs.rmSync(dir, { recursive: true, force: true }) })

  traceDb.recordSteps('bg-cancel', [
    {
      seq: 1, at: 110, kind: 'tool', callId: 'ed-1', name: 'edit',
      args: { file_path: 'src/native-edit.ts', old_string: 'OLD_BODY_'.repeat(3_000), new_string: 'NEW_BODY_'.repeat(3_000) },
      status: 'completed',
    },
    {
      seq: 2, at: 120, kind: 'tool', callId: 'ap-partial', name: 'apply_patch',
      args: {
        input: '*** Begin Patch\n*** Add File: src/committed.ts\n+ok\n*** Update File: src/old.ts\n*** Move to: src/moved-dest.ts\n@@\n-x\n+y\n*** Add File: src/skipped.ts\n+no\n*** End Patch',
      },
      status: 'completed',
      result: {
        content: [{
          type: 'text',
          text: [
            'Patch stopped after 1 of 3 operations.',
            'Completed:',
            'A src/committed.ts',
            'Failed:',
            '- operation 2 (move src/old.ts -> src/moved-dest.ts, patch line 4): EACCES unlink src/old.ts',
            '  destination src/moved-dest.ts was written; source src/old.ts remains',
            'Not executed:',
            '- operation 3 (add src/skipped.ts)',
          ].join('\n'),
        }],
      },
    },
    {
      seq: 3, at: 130, kind: 'tool', callId: 'ap-huge', name: 'apply_patch',
      args: { input: `*** Begin Patch\n*** Add File: src/huge-patch.ts\n+${'X'.repeat(270_000)}\n*** End Patch` },
      status: 'completed',
      result: {
        content: [{ type: 'text', text: 'Success. Updated the following files:\nA src/huge-patch.ts' }],
        meta: { diffs: [{ path: 'src/huge-patch.ts', oldText: '', newText: 'D'.repeat(80_000) }] },
      },
    },
    // Derive tool failures and cancellations directly from authentic DSH 0.2.2-rc.2 session events (`error: { name, code }`).
    ...stepsFrom([
      { seq: 8, time: 140, type: 'tool/call', data: { turn: 1, step: 2, callId: 'ed-fail', name: 'edit', arguments: '{"file_path":"src/bad.ts","old_string":"a","new_string":"b"}' } },
      {
        seq: 9, time: 141, type: 'tool/result', surfaceOp: 'append',
        data: {
          turn: 1, step: 2,
          message: { role: 'tool', toolCallId: 'ed-fail', isError: true, content: [{ type: 'text', text: '[FsError: EDIT_NOT_FOUND] old_string not found in src/bad.ts' }] },
          error: { name: 'FsError', code: 'EDIT_NOT_FOUND' },
        },
      },
      { seq: 10, time: 150, type: 'tool/call', data: { turn: 1, step: 3, callId: 'run-aborted', name: 'bash', arguments: '{"command":"npm run smoke","description":"跑冒烟测试"}' } },
      { seq: 11, time: 151, type: 'tool/call', data: { turn: 1, step: 3, callId: 'queued-aborted', name: 'read', arguments: '{"file_path":"README.md"}' } },
      {
        seq: 12, time: 155, type: 'tool/result', surfaceOp: 'append',
        data: {
          turn: 1, step: 3,
          message: { role: 'tool', toolCallId: 'run-aborted', isError: true, content: [{ type: 'text', text: '[AbortError] Operation cancelled by user' }] },
          error: { name: 'AbortError', code: 'ABORTED' },
        },
      },
      {
        seq: 13, time: 156, type: 'tool/result', surfaceOp: 'append',
        data: {
          turn: 1, step: 3,
          message: { role: 'tool', toolCallId: 'queued-aborted', isError: true, content: [{ type: 'text', text: '[AbortError] Cancelled before execution' }] },
          error: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' },
        },
      },
    ]),
  ])

  const window = traceDb.toolStepsOf('bg-cancel', { startedAt: 100 })
  const rawWindowJson = JSON.stringify(window)
  assert.equal(rawWindowJson.includes('OLD_BODY_'), false, 'DSH native edit old_string stripped in SQLite')
  assert.equal(rawWindowJson.includes('NEW_BODY_'), false, 'DSH native edit new_string stripped in SQLite')
  assert.equal(rawWindowJson.includes('DDDDDDDDDD'), false, 'apply_patch meta.diffs excluded in SQLite')

  let now = 100
  const reg = createTaskRegistry({
    now: () => now,
    readSteps: (id, options) => traceDb.toolStepsOf(id, options),
  })
  reg.put({ id: 'bg-cancel', title: '取消与补丁验证', startedAt: 100 }, false)
  reg.restart('bg-cancel', 'r1')
  now = 200
  reg.receive({ type: 'task_end', taskId: 'bg-cancel', stopReason: 'cancelled' })

  const state = reg.query({ op: 'state', sessionId: 'bg-cancel' }, { kind: 'main' })
  assert.equal(state.session.status, 'stopped')
  assert.deepEqual(state.checkpoint.interruptedStep, {
    seq: 10,
    tool: 'bash',
    summary: '跑冒烟测试 (npm run smoke)',
    status: 'stopped',
  }, 'selects actually started ABORTED step and skips queued ABORTED_BEFORE_DISPATCH step')
  assert.equal(state.steps.items.find(item => item.seq === 8)?.status, 'failed')
  assert.equal(state.steps.items.find(item => item.seq === 8)?.error, '[FsError: EDIT_NOT_FOUND] old_string not found in src/bad.ts')
  assert.equal(state.steps.items.find(item => item.seq === 10)?.status, 'stopped')
  assert.equal(state.steps.items.find(item => item.seq === 10)?.error, undefined)
  assert.equal(state.steps.items.find(item => item.seq === 11)?.status, 'stopped')
  assert.deepEqual(state.modifiedFiles, [
    'src/native-edit.ts',
    'src/committed.ts',
    'src/moved-dest.ts',
    'src/huge-patch.ts',
  ], 'records committed files from partial/partial-move and >262KB apply_patch while excluding failed/skipped ops')

  // Multi-file apply_patch (>9,000 chars) covering both a completed move (`meta.diffs` carries deleted source)
  // and a partial-failed move (`destination ... was written`).
  const longPatchCompleted = Array.from({ length: 44 }, (_, idx) =>
    `M /work/repo/packages/feature-module-${String(idx).padStart(2, '0')}/${'subpath-segment/'.repeat(10)}component-${idx}.ts`)
  const longPatchReport = [
    'Patch stopped after 45 of 46 operations.',
    'Completed:',
    ...longPatchCompleted,
    'M /work/repo/src/done-new.ts',
    'Failed:',
    '- operation 46 (move /work/repo/src/legacy-entry.ts -> /work/repo/src/final-moved-entry.ts, patch line 400): EPERM unlink',
    '  destination /work/repo/src/final-moved-entry.ts was written; source /work/repo/src/legacy-entry.ts remains',
  ].join('\n')
  assert.ok(longPatchReport.length > 9_000, `expected >9000-char patch report, got ${longPatchReport.length}`)
  traceDb.recordSteps('bg-long-patch', [{
    seq: 1, at: 110, kind: 'tool', callId: 'ap-46', name: 'apply_patch',
    args: { input: '*** Begin Patch\n*** Update File: src/done-old.ts\n*** Move to: src/done-new.ts\n@@\n-old\n+new\n*** End Patch' },
    status: 'completed',
    result: {
      content: [{ type: 'text', text: longPatchReport }],
      meta: {
        diffs: [
          { path: '/work/repo/src/done-old.ts', oldText: 'old\n', newText: '' },
          { path: '/work/repo/src/done-new.ts', oldText: 'old\n', newText: 'new\n' },
        ],
        stopped: true,
      },
    },
  }])
  reg.put({ id: 'bg-long-patch', title: '长补丁报告', startedAt: 100 }, true)
  const longPatchState = reg.query({ op: 'state', sessionId: 'bg-long-patch' }, { kind: 'main' })
  assert.equal(longPatchState.modifiedFiles?.length, 47)
  assert.equal(longPatchState.modifiedFiles?.includes('/work/repo/src/done-old.ts'), true, 'completed move records deleted source path from meta.diffs')
  assert.equal(longPatchState.modifiedFiles?.includes('/work/repo/src/done-new.ts'), true, 'completed move includes destination path')
  assert.equal(longPatchState.modifiedFiles?.at(-1), '/work/repo/src/final-moved-entry.ts')
  assert.equal(longPatchState.modifiedFiles?.every(file => file.endsWith('.ts')), true, 'no path is truncated mid-line')

  // Partial patch that updates `src/new.ts` and skips `old.ts -> new.ts` never includes skipped/failed operations.
  traceDb.recordSteps('bg-skipped-move', [{
    seq: 1, at: 110, kind: 'tool', callId: 'ap-skip-mv', name: 'apply_patch',
    args: {
      input: '*** Begin Patch\n*** Update File: src/new.ts\n@@\n-a\n+b\n*** Update File: bad.ts\n@@\n-missing\n+x\n*** Update File: old.ts\n*** Move to: new.ts\n*** End Patch',
    },
    status: 'completed',
    result: {
      content: [{
        type: 'text',
        text: [
          'Patch stopped after 1 of 3 operations.',
          'Completed:',
          'M /repo/src/new.ts',
          'Failed:',
          '- operation 2 (update /repo/bad.ts, patch line 6): hunk failed',
          'Not executed:',
          '- operation 3 (move /repo/old.ts)',
        ].join('\n'),
      }],
      meta: { diffs: [{ path: '/repo/src/new.ts', oldText: 'a', newText: 'b' }], stopped: true },
    },
  }])
  reg.put({ id: 'bg-skipped-move', title: '跳过移动验证', startedAt: 100 }, true)
  const skippedMoveState = reg.query({ op: 'state', sessionId: 'bg-skipped-move' }, { kind: 'main' })
  assert.deepEqual(skippedMoveState.modifiedFiles, ['/repo/src/new.ts'])

  // Worst-case JSON-escaped characters (\u0001 -> 6x expansion) with limit=1 still respect the 38,000-char cap.
  const esc = '\u0001'.repeat(300)
  const escapedSteps: Step[] = [
    {
      seq: 1, at: 101, kind: 'tool', callId: 'td', name: 'todo_write',
      args: { todos: Array.from({ length: 30 }, () => ({ content: esc, status: 'in_progress' })) },
      status: 'completed',
    },
    ...Array.from({ length: 10 }, (_, idx): Step => ({
      seq: idx + 2, at: 102 + idx, kind: 'tool', callId: `wt-${idx}`, name: 'prepare_worktree',
      args: { repo: esc }, status: 'completed',
      result: { content: JSON.stringify({ worktreePath: `/wt/${idx}/${esc}`, branch: `b/${idx}/${esc}` }) },
    })),
    ...Array.from({ length: 50 }, (_, idx): Step => ({
      seq: idx + 20, at: 120 + idx, kind: 'tool', callId: `wr-${idx}`, name: 'write',
      args: { file_path: `/f/${idx}/${esc}` }, status: 'completed',
    })),
  ]
  const escReg = createTaskRegistry({ now: () => 300, readSteps: () => escapedSteps })
  escReg.put({ id: 'bg-esc', title: esc, cwd: esc, startedAt: 100, resultPreview: esc.repeat(4) }, true)
  const escJson = JSON.stringify(escReg.query({ op: 'state', sessionId: 'bg-esc', limit: 1 }, { kind: 'main' }))
  assert.ok(escJson.length <= 38_000, `expected escaped JSON <= 38000 chars, got ${escJson.length}`)

  // Legacy pre-upgrade trace.db never rewrites `steps` rows on startup or read, and `toolStepsOf` stays 100% read-only under concurrent write locks.
  const legacyFile = path.join(dir, 'legacy-trace.db')
  const rawLegacy = new DatabaseSync(legacyFile)
  rawLegacy.exec(`CREATE TABLE steps (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
    call_id TEXT, name TEXT, args TEXT, text TEXT, status TEXT, result TEXT, PRIMARY KEY (session_id, seq)
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta VALUES ('contract_version', '2');
  CREATE TRIGGER forbid_steps_rewrite BEFORE UPDATE ON steps BEGIN SELECT RAISE(ABORT, 'must never rewrite legacy steps rows'); END;`)
  rawLegacy.exec('BEGIN')
  const ins = rawLegacy.prepare('INSERT INTO steps VALUES (?,?,?,?,?,?,?,?,?,?)')
  ins.run('bg-legacy', 1, 110, 'tool', 'c1', 'write', JSON.stringify({ file_path: 'src/legacy.ts', content: 'abc' }), null, 'completed', 'null')
  ins.run('bg-legacy', 2, 111, 'tool', 'c-ap', 'apply_patch', '{}', null, 'completed', JSON.stringify({ content: [{ type: 'text', text: 'Success. Updated the following files:\nA /repo/src/big-add.ts\nM /repo/src/new-m.ts' }] }))
  for (let i = 0; i < 505; i += 1) {
    ins.run('bg-legacy', 3 + i, 112 + i, 'tool', `v-${i}`, 'str_replace_editor', JSON.stringify({ command: 'view', path: `src/ro-${i}.ts` }), null, 'completed', 'null')
  }
  ins.run('bg-legacy', 600, 700, 'tool', 'c-abort', 'bash', JSON.stringify({ command: 'npm test' }), null, 'failed', JSON.stringify({ error: { name: 'AbortError', code: 'ABORTED' } }))
  for (let i = 0; i < 70; i += 1) {
    ins.run('bg-legacy', 601 + i, 701 + i, 'tool', `q-${i}`, 'read', JSON.stringify({ file_path: 'README.md' }), null, 'failed', JSON.stringify({ error: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' } }))
  }
  ins.run('chat-old', 1, 50, 'tool', 'chat-1', 'apply_patch', '{}', null, 'completed', JSON.stringify({ content: 'Success.', meta: { diffs: [{ path: 'a', oldText: 'B'.repeat(200_000), newText: '' }] } }))
  rawLegacy.exec('COMMIT')
  rawLegacy.close()

  const upgradedDb = openTraceDb({ file: legacyFile })
  t.after(() => upgradedDb.close())
  upgradedDb.recordSteps('bg-legacy', [{
    seq: 671, at: 750, kind: 'tool', callId: 'c-new', name: 'edit',
    args: { file_path: 'src/resumed.ts', old_string: 'x', new_string: 'y' },
    status: 'completed',
  }])
  const writerLock = new DatabaseSync(legacyFile)
  writerLock.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;')
  t.after(() => { try { writerLock.exec('ROLLBACK') } catch {} writerLock.close() })

  const legacyReg = createTaskRegistry({ now: () => 900, readSteps: (id, opts) => upgradedDb.toolStepsOf(id, opts) })
  legacyReg.put({ id: 'bg-legacy', title: '旧库升级兼容', startedAt: 100, endedAt: 800, status: 'stopped' }, true)
  const legacyState = legacyReg.query({ op: 'state', sessionId: 'bg-legacy' }, { kind: 'main' })
  assert.deepEqual(legacyState.modifiedFiles, ['src/legacy.ts', '/repo/src/big-add.ts', '/repo/src/new-m.ts', 'src/resumed.ts'])
  assert.equal(legacyState.checkpoint.interruptedStep?.seq, 600)
  assert.equal(legacyState.checkpoint.interruptedStep?.status, 'stopped')

  // Thought-first new sessions keep `from_seq = 0` so they stay on the narrow `step_meta` fast path.
  traceDb.recordSteps('bg-thought-first', [
    { seq: 1, at: 100, kind: 'thought', text: '先思考再执行' },
    { seq: 2, at: 101, kind: 'tool', callId: 'w-1', name: 'write', args: { file_path: 'src/first.ts', content: 'ok' }, status: 'completed' },
  ])
  const checkRaw = new DatabaseSync(path.join(dir, 'trace.db'))
  t.after(() => checkRaw.close())
  assert.equal(
    (checkRaw.prepare('SELECT from_seq FROM step_meta_sessions WHERE session_id = ?').get('bg-thought-first') as { from_seq?: number } | undefined)?.from_seq,
    0,
  )
})
