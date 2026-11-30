import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Step } from '../plugins/trace/lib/steps.ts'
import { createTaskRegistry, parseTaskQuery } from '../src/backend/task-registry.ts'
import { createTaskRuntime } from '../src/backend/task-runtime.ts'
import { createTaskStore } from '../src/backend/task-store.ts'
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

  const registry = createTaskRegistry({
    now: () => 500,
    readSteps: (id) => (id === 'task-1' ? steps : []),
    readOutput: (id) => (id === 'task-1' ? '已经改完 auth.ts，正在跑单测……' : null),
  })
  registry.put({ id: 'task-1', title: '修复鉴权刷新', cwd: '/work', startedAt: 100 }, true)

  const state = registry.query({ op: 'state', sessionId: 'task-1' }, { kind: 'main' })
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
  pendingPermissions = [{ requestId: 'perm-1', toolCall: { toolCallId: 'c2', title: '运行 deploy.sh' } }]
  runtime.dsh.receive({ type: 'permission', taskId: 'bg-1', requestId: 'perm-1', sessionId: 'bg-1', toolCall: { toolCallId: 'c2', title: '运行 deploy.sh' }, options: [] })

  const parsed = parseTaskQuery({ op: 'state', sessionId: ' bg-1 ', limit: 999 })
  assert.deepEqual(parsed, { op: 'state', sessionId: 'bg-1', limit: 50 })

  const state = runtime.agent.query(parsed, { kind: 'main', cwd: '/repo-b' })
  assert.ok('session' in state)
  assert.equal(state.session.waitingFor, 'permission')
  assert.equal(state.checkpoint.activeAction, '运行 deploy.sh')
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
