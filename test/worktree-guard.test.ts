import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { allocateWorktreeNames, sanitizeSlug } from '../plugins/worktree/lib/name.ts'
import {
  checkWriteTarget,
  extractMutationPaths,
  findNearestGitRoot,
  isGitMetadataPath,
  isPathWithin,
  parseManagedWorktreeRoot,
} from '../plugins/worktree/lib/paths.ts'
import { vivaWorktreeProjection } from '../plugins/worktree/lib/projection.ts'
import { CREATED_RECORD, type WorktreeRecord } from '../plugins/worktree/lib/types.ts'
import { apply as applyWorktreePlugin } from '../plugins/worktree/index.ts'
import { admit, grantPlan, INITIAL_TURN_GRANTS, layerOf, MAIN_SCOPE } from '../plugins/routing/lib/policy.ts'
import { parsePlan } from '../src/shared/request-routing/protocol.ts'

test('allocateWorktreeNames generates flat collision-resistant directory names and viva/* branches', () => {
  assert.equal(sanitizeSlug('  Fix Login/Retry!! '), 'fix-login-retry')
  assert.equal(sanitizeSlug('viva/already-prefixed'), 'already-prefixed')
  assert.equal(sanitizeSlug('   '), 'task')

  const first = allocateWorktreeNames('6b1f02c4-1111-4222-8333-444455556666', 'Fix Auth')
  const second = allocateWorktreeNames('6b1f02c4-1111-4222-8333-444455556666', 'Fix Auth')
  assert.match(first.directoryName, /^fix-auth-6b1f02-[0-9a-f]{4}$/)
  assert.equal(first.directoryName.includes('/'), false, 'directory stays flat under .agents/worktrees')
  assert.equal(first.branch, `viva/${first.directoryName}`)
  assert.notEqual(first.directoryName, second.directoryName)
})

test('extractMutationPaths covers write, edit, apply_patch (including moves), and str_replace_editor', () => {
  assert.deepEqual(extractMutationPaths('write', { file_path: 'repo-a/src/a.ts', content: 'x' }), ['repo-a/src/a.ts'])
  assert.deepEqual(extractMutationPaths('edit', { file_path: 'repo-a/src/a.ts', old_string: 'a', new_string: 'b' }), ['repo-a/src/a.ts'])
  assert.deepEqual(extractMutationPaths('str_replace_editor', { command: 'view', path: '/ws/repo-a/a.ts' }), [])
  assert.deepEqual(extractMutationPaths('str_replace_editor', { command: 'str_replace', path: '/ws/repo-a/a.ts' }), ['/ws/repo-a/a.ts'])

  const patch = [
    '*** Begin Patch',
    '*** Add File: repo-a/new.ts',
    '+export const x = 1',
    '*** Update File: repo-b/old.ts',
    '*** Move to: repo-b/renamed.ts',
    '@@',
    '-old',
    '+new',
    '*** Delete File: repo-c/obsolete.ts',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(extractMutationPaths('apply_patch', { input: patch }), [
    'repo-a/new.ts',
    'repo-b/old.ts',
    'repo-b/renamed.ts',
    'repo-c/obsolete.ts',
  ])
  assert.deepEqual(extractMutationPaths('apply_patch', { input: 'not a valid patch' }), [])
})

test('path containment and .git metadata detection preserve case-sensitive dirs while normalizing Windows drives and .git markers', () => {
  assert.equal(isPathWithin('/ws/repo-a', '/ws/repo-a/src/index.ts', 'linux'), true)
  assert.equal(isPathWithin('/ws/repo-a', '/ws/repo-ab/src/index.ts', 'linux'), false)
  assert.equal(isPathWithin('/Volumes/CaseSensitive/Repo', '/Volumes/CaseSensitive/repo/a.ts', 'darwin'), false, 'distinct casing on case-sensitive volumes is not conflated')
  assert.equal(isPathWithin('C:\\Work\\RepoA', 'c:\\Work\\RepoA\\src\\a.ts', 'win32'), true, 'Windows drive letter normalized')
  assert.equal(isPathWithin('C:\\Work\\RepoA', 'C:\\Work\\repoa\\src\\a.ts', 'win32'), false, 'distinct segment casing preserved after realpath')
  assert.equal(isPathWithin('C:\\Work\\RepoA', 'C:\\Work\\RepoA2\\a.ts', 'win32'), false)

  assert.equal(isGitMetadataPath('/ws/repo-a/.git/hooks/pre-commit', 'linux'), true)
  assert.equal(isGitMetadataPath('/ws/repo-a/.GIT/config', 'darwin'), true)
  assert.equal(isGitMetadataPath('C:\\Work\\RepoA\\.Git\\HEAD', 'win32'), true)
  assert.equal(isGitMetadataPath('/ws/repo-a/.github/workflows/ci.yml', 'linux'), false)
  assert.equal(isGitMetadataPath('/ws/repo-a/.gitignore', 'linux'), false)

  assert.deepEqual(parseManagedWorktreeRoot('/ws/repo-a/.agents/worktrees/fix-1234', 'linux'), {
    sourceRepo: '/ws/repo-a',
    entryName: 'fix-1234',
  })
  assert.equal(parseManagedWorktreeRoot('/ws/repo-a/workspace/feature-x', 'linux'), null)
})

test('checkWriteTarget allows plain files and session-owned worktrees while blocking primary checkouts, sibling worktrees, and nested repos', () => {
  const gitDirs = new Set([
    '/ws/repo-a',
    '/ws/repo-a/.agents/worktrees/task-1',
    '/ws/repo-a/.agents/worktrees/task-2',
    '/ws/repo-a/.agents/worktrees/task-1/vendor/subrepo',
    '/ws/repo-b',
  ])
  const hasGitMarker = (dir: string) => gitDirs.has(dir)
  const owned: WorktreeRecord[] = [{
    repositoryRoot: '/ws/repo-a',
    commonDir: '/ws/repo-a/.git',
    worktreePath: '/ws/repo-a/.agents/worktrees/task-1',
    branch: 'viva/task-1',
    baseCommit: '0'.repeat(40),
  }]

  // 1. Non-git document inside workspace -> allowed
  assert.deepEqual(
    checkWriteTarget({ targetPath: '/ws/notes/summary.md', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker }),
    { allowed: true },
  )

  // 2. Session's own worktree -> allowed
  assert.deepEqual(
    checkWriteTarget({ targetPath: '/ws/repo-a/.agents/worktrees/task-1/src/app.ts', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker }),
    { allowed: true },
  )

  // 3. Direct .git metadata inside owned worktree -> denied
  const dotGit = checkWriteTarget({ targetPath: '/ws/repo-a/.agents/worktrees/task-1/.git', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker })
  assert.equal(dotGit.allowed, false)

  // 4. Primary checkout of repo-a (session already owns task-1) -> denied with exact mapped path + read-first reminder
  const primaryA = checkWriteTarget({ targetPath: '/ws/repo-a/src/app.ts', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker })
  assert.equal(primaryA.allowed, false)
  if (!primaryA.allowed) {
    assert.match(primaryA.reason, /\/ws\/repo-a\/\.agents\/worktrees\/task-1\/src\/app\.ts/)
    assert.match(primaryA.reason, /read/)
  }

  // 5. Another session's worktree in repo-a -> denied and mapped back to this session's task-1 worktree
  const siblingWt = checkWriteTarget({ targetPath: '/ws/repo-a/.agents/worktrees/task-2/src/app.ts', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker })
  assert.equal(siblingWt.allowed, false)
  if (!siblingWt.allowed) {
    assert.match(siblingWt.reason, /\/ws\/repo-a\/\.agents\/worktrees\/task-1\/src\/app\.ts/)
  }

  // 6. Unacquired repo-b -> denied with prepare_worktree({ repo: "repo-b" }) guidance
  const primaryB = checkWriteTarget({ targetPath: '/ws/repo-b/README.md', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker })
  assert.equal(primaryB.allowed, false)
  if (!primaryB.allowed) {
    assert.match(primaryB.reason, /prepare_worktree\(\{"repo":"repo-b"\}\)/)
  }

  // 7. Unregistered nested git repository inside owned worktree -> denied
  const nested = checkWriteTarget({ targetPath: '/ws/repo-a/.agents/worktrees/task-1/vendor/subrepo/lib.ts', workspaceRoot: '/ws', ownedWorktrees: owned, platform: 'linux', hasGitMarker })
  assert.equal(nested.allowed, false)

  // 8. Outer .git above workspaceRoot denies structured writes and advises opening the outer repository root
  assert.equal(findNearestGitRoot('/outer/sub-ws/docs', '/outer/sub-ws', { platform: 'linux', hasGitMarker: dir => dir === '/outer' }), null)
  const outerSubdirWrite = checkWriteTarget({
    targetPath: '/outer/sub-ws/docs/readme.md',
    workspaceRoot: '/outer/sub-ws',
    ownedWorktrees: [],
    platform: 'linux',
    hasGitMarker: dir => dir === '/outer',
  })
  assert.equal(outerSubdirWrite.allowed, false)
  if (!outerSubdirWrite.allowed) {
    assert.match(outerSubdirWrite.reason, /\/outer/)
  }

  // 9. Standalone / --separate-git-dir metadata directories inside workspace (no `.git` segment) are denied
  const separateAdminWrite = checkWriteTarget({
    targetPath: '/ws/git-admin/repo-a/hooks/pre-commit',
    workspaceRoot: '/ws',
    ownedWorktrees: [],
    platform: 'linux',
    hasGitMarker: () => false,
    isGitAdminDir: dir => dir === '/ws/git-admin/repo-a',
  })
  assert.equal(separateAdminWrite.allowed, false)

  const ownedCommonDirWrite = checkWriteTarget({
    targetPath: '/ws/custom-common-dir/config',
    workspaceRoot: '/ws',
    ownedWorktrees: [{
      repositoryRoot: '/ws/repo-a',
      commonDir: '/ws/custom-common-dir',
      worktreePath: '/ws/repo-a/.agents/worktrees/task-1',
      branch: 'viva/task-1',
      baseCommit: '0'.repeat(40),
    }],
    platform: 'linux',
    hasGitMarker: () => false,
    isGitAdminDir: () => false,
  })
  assert.equal(ownedCommonDirWrite.allowed, false)

  // 10. Real filesystem probe: standalone Git admin dir with symlinked `objects` & `refs` is denied by defaultIsGitAdminDir
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-sym-'))
  try {
    const backing = path.join(tmpWs, 'backing-store')
    fs.mkdirSync(path.join(backing, 'obj'), { recursive: true })
    fs.mkdirSync(path.join(backing, 'ref'), { recursive: true })
    const symGit = path.join(tmpWs, 'sym-git-admin')
    fs.mkdirSync(symGit, { recursive: true })
    fs.writeFileSync(path.join(symGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    fs.symlinkSync(path.join(backing, 'obj'), path.join(symGit, 'objects'), 'dir')
    fs.symlinkSync(path.join(backing, 'ref'), path.join(symGit, 'refs'), 'dir')

    const symDecision = checkWriteTarget({
      targetPath: path.join(symGit, 'hooks/post-checkout'),
      workspaceRoot: tmpWs,
      ownedWorktrees: [],
    })
    assert.equal(symDecision.allowed, false)
    if (!symDecision.allowed) {
      assert.match(symDecision.reason, /独立 Git 元数据目录/)
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true })
  }

  // 11. Outside-workspace writable paths: plain `/tmp/note.txt` is deferred (`allowed: true`), while `/tmp/ext-repo/...` is denied
  assert.deepEqual(
    checkWriteTarget({
      targetPath: '/tmp/scratch-note.txt',
      workspaceRoot: '/ws',
      ownedWorktrees: [],
      platform: 'linux',
      hasGitMarker: () => false,
      isGitAdminDir: () => false,
    }),
    { allowed: true },
  )
  const extRepoDecision = checkWriteTarget({
    targetPath: '/tmp/ext-repo/src/index.ts',
    workspaceRoot: '/ws',
    ownedWorktrees: [],
    platform: 'linux',
    hasGitMarker: dir => dir === '/tmp/ext-repo',
    isGitAdminDir: () => false,
  })
  assert.equal(extRepoDecision.allowed, false)
})

test('vivaWorktreeProjection ignores fork-inherited records and keeps own session creations', () => {
  const initial = vivaWorktreeProjection.init({ id: 's-child' } as never, SessionLogOffset(2))
  const makeEvent = (seq: number, repositoryRoot: string, worktreePath: string): SessionEvent => ({
    seq: SessionSeq(seq),
    time: 1000 + seq,
    type: CREATED_RECORD,
    ignorable: true,
    data: {
      repositoryRoot,
      commonDir: `${repositoryRoot}/.git`,
      worktreePath,
      branch: 'viva/demo-123456-abcd',
      baseCommit: 'a'.repeat(40),
    },
  } as unknown as SessionEvent)

  const afterInherited = vivaWorktreeProjection.apply(initial, makeEvent(1, '/ws/repo-a', '/ws/repo-a/.agents/worktrees/parent-wt'))
  assert.deepEqual(afterInherited.created, [], 'fork-inherited record below inheritedEventCount must not grant write ownership')

  const afterOwn = vivaWorktreeProjection.apply(afterInherited, makeEvent(2, '/ws/repo-a', '/ws/repo-a/.agents/worktrees/child-wt'))
  assert.equal(afterOwn.created.length, 1)
  assert.equal(afterOwn.created[0]!.worktreePath, '/ws/repo-a/.agents/worktrees/child-wt')
})

test('cleanup_worktrees is routable as a main-conversation app_action while prepare_worktree stays execution-only', () => {
  assert.equal(layerOf('cleanup_worktrees'), 'app-change')
  assert.equal(MAIN_SCOPE.includes('cleanup_worktrees'), true)
  assert.equal(layerOf('prepare_worktree'), 'execution')
  assert.equal(MAIN_SCOPE.includes('prepare_worktree'), false)

  const plan = {
    goals: [{ goal: '清理工作树', disposition: 'app_operation' as const }],
    actions: [{ kind: 'app_action' as const, operation: 'cleanup_worktrees' as const }],
  }
  const parsed = parsePlan(plan)
  assert.deepEqual(parsed, { plan })

  assert.equal(admit(INITIAL_TURN_GRANTS, 'cleanup_worktrees').allowed, false)
  const granted = grantPlan(INITIAL_TURN_GRANTS, plan)
  const used = admit(granted, 'cleanup_worktrees')
  assert.equal(used.allowed, true)
  assert.equal(admit(used.state, 'cleanup_worktrees').allowed, false, 'single grant consumed once')
})

test('agent/created aligns legacy subdirectory workingDirectory back to workspaceRoot without redundant updates', async () => {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const setCalls: string[] = []
  let currentDir = '/ws/repo-a'

  const mockCtx = {
    sessionProjections: {
      register: async () => ({ stateOf: () => ({ created: [] }) }),
    },
    systemPrompt: {
      getSectionOrder: () => 100,
      section: () => {},
    },
    tools: {
      get: () => undefined,
      register: () => {},
    },
    sandboxPolicy: {
      resolve: () => ({ workspaceRoot: '/ws', mode: 'workspace-write' }),
    },
    workingDirectory: {
      get: () => currentDir,
      set: async (_agent: unknown, nextDir: string) => {
        setCalls.push(nextDir)
        currentDir = nextDir
        return nextDir
      },
    },
    fs: {
      resolve: async (target: string) => target,
      processPath: (target: string) => target,
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      listeners.set(event, fn)
    },
  }

  await applyWorktreePlugin(mockCtx as never)
  const onAgentCreated = listeners.get('agent/created')
  assert.ok(onAgentCreated, 'registers agent/created listener')

  const fakeAgent = { session: { id: 's-legacy' } }
  await onAgentCreated({ agent: fakeAgent, source: 'resume' })
  assert.deepEqual(setCalls, ['/ws'], 'legacy subdirectory cwd is reset to workspaceRoot on resume')

  await onAgentCreated({ agent: fakeAgent, source: 'resume' })
  assert.deepEqual(setCalls, ['/ws'], 'already-aligned session triggers zero redundant workingDirectory.set calls')
})

test('read-only mode still inspects checkout identity in pre-step and denies writes to foreign or missing worktrees', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-guard-ro-'))
  try {
    const repoA = path.join(tmpWs, 'repo-a')
    const repoB = path.join(tmpWs, 'repo-b')
    const foreignWt = path.join(repoA, '.agents/worktrees/foreign-wt')
    const missingWt = path.join(repoB, '.agents/worktrees/missing-wt')
    fs.mkdirSync(path.join(repoA, '.git'), { recursive: true })
    fs.mkdirSync(path.join(repoB, '.git'), { recursive: true })
    fs.mkdirSync(foreignWt, { recursive: true })
    // `foreignWt` has no `.git` file -> `inspectCheckoutState` classifies it as `'foreign'`; `missingWt` does not exist -> `'missing'`.

    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const records: WorktreeRecord[] = [
      {
        repositoryRoot: repoA,
        commonDir: path.join(repoA, '.git'),
        worktreePath: foreignWt,
        branch: 'viva/foreign-wt',
        baseCommit: '1'.repeat(40),
      },
      {
        repositoryRoot: repoB,
        commonDir: path.join(repoB, '.git'),
        worktreePath: missingWt,
        branch: 'viva/missing-wt',
        baseCommit: '2'.repeat(40),
      },
    ]

    const mode: 'read-only' | 'workspace-write' = 'read-only'
    const mockCtx = {
      sessionProjections: {
        register: async () => ({ stateOf: () => ({ created: records }) }),
      },
      systemPrompt: {
        getSectionOrder: () => 100,
        section: () => {},
      },
      tools: {
        get: (toolName: string) => (toolName === 'prepare_worktree' ? {} : undefined),
        register: () => {},
      },
      sandboxPolicy: {
        resolve: () => ({ workspaceRoot: tmpWs, mode }),
      },
      workingDirectory: {
        get: () => tmpWs,
        ensure: async () => tmpWs,
        set: async () => tmpWs,
      },
      fs: {
        resolve: async (target: string, opts?: { cwd?: string }) => (path.isAbsolute(target) ? target : path.join(opts?.cwd ?? tmpWs, target)),
        processPath: (target: string) => target,
        lstat: async (target: string) => {
          try {
            const stat = fs.lstatSync(target)
            return { type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other' }
          } catch {
            return undefined
          }
        },
      },
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(event, fn)
      },
    }

    await applyWorktreePlugin(mockCtx as never)
    const onPreStep = listeners.get('agent/pre-step')!
    const onPreExecute = listeners.get('tools/pre-execute')!
    const fakeAgent = { session: { id: 's-ro' } }
    const signal = new AbortController().signal

    const stepDecision = await onPreStep(
      { agent: fakeAgent, signal, messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: Array<{ content: Array<{ text: string }> }> }
    assert.equal(stepDecision.kind, 'enter')
    assert.equal(stepDecision.messages.length, 1, 'emits restoration notice even in read-only mode')
    assert.match(stepDecision.messages[0]!.content[0]!.text, /foreign-wt/)
    assert.match(stepDecision.messages[0]!.content[0]!.text, /missing-wt/)

    // Even if user approves a one-shot write in read-only mode, pre-execute denies both foreign and missing worktree paths
    const foreignWrite = await onPreExecute(
      {
        agent: fakeAgent,
        name: 'write',
        arguments: { file_path: path.join(foreignWt, 'src/a.ts'), content: 'x' },
        signal,
      },
      async () => ({ kind: 'allow' }),
    ) as { kind: string }
    assert.equal(foreignWrite.kind, 'deny')

    const missingWrite = await onPreExecute(
      {
        agent: fakeAgent,
        name: 'write',
        arguments: { file_path: path.join(missingWt, 'src/b.ts'), content: 'x' },
        signal,
      },
      async () => ({ kind: 'allow' }),
    ) as { kind: string }
    assert.equal(missingWrite.kind, 'deny')
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true })
  }
})
