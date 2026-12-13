import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installedDshVersion, PERSONA, resolvePlugins } from '../src/backend/app-plugins.ts'
import { DSH_PROFILE } from '../src/backend/config.ts'
import { ensureDshProfile } from '../src/backend/dsh-profile.ts'
import { DSH_TIMEOUT_MS, eventually, replies, ROOT, startHarness } from './fixtures/dsh-harness.ts'
import { routeFixtureTools } from './fixtures/fake-llm.ts'

/** End-to-end verification of viva-worktree inside the real dsh with real Git repositories. */

type ContentPart = { type?: string; name?: string; text?: string; input?: Record<string, unknown>; content?: unknown; is_error?: boolean }
type RawRequest = { system?: unknown; tools?: Array<{ name: string }>; messages: Array<{ role: string; content: ContentPart[] | string }> }

function partsOf(content: ContentPart[] | string | undefined): ContentPart[] {
  if (!content) return []
  return Array.isArray(content) ? content : [{ type: 'text', text: content }]
}

function userTexts(req: RawRequest): string {
  return req.messages
    .filter(m => m.role === 'user')
    .flatMap(m => partsOf(m.content))
    .filter(p => p.type === 'text')
    .map(p => p.text ?? '')
    .join('\n')
}

function toolUses(req: RawRequest): Array<{ name: string; input: Record<string, unknown> }> {
  return req.messages
    .filter(m => m.role === 'assistant')
    .flatMap(m => partsOf(m.content))
    .filter(p => p.type === 'tool_use' && typeof p.name === 'string')
    .map(p => ({ name: p.name!, input: (p.input ?? {}) as Record<string, unknown> }))
}

function toolResults(req: RawRequest): Array<{ text: string; isError: boolean }> {
  return req.messages
    .filter(m => m.role === 'user')
    .flatMap(m => partsOf(m.content))
    .filter(p => p.type === 'tool_result')
    .map(p => {
      const text = typeof p.content === 'string'
        ? p.content
        : Array.isArray(p.content)
          ? (p.content as ContentPart[]).map(c => c.text ?? '').join('')
          : ''
      return { text, isError: Boolean(p.is_error) }
    })
}

function initGitRepo(repoDir: string, files: Record<string, string>, initArgs: string[] = []): string {
  fs.mkdirSync(repoDir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repoDir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    encoding: 'utf8',
  }).trim()
  git('init', ...initArgs, '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  git('add', '-A')
  git('commit', '-m', 'init')
  return git('rev-parse', 'HEAD')
}

function supportsReftable(probeDir: string): boolean {
  try {
    execFileSync('git', ['init', '--ref-format=reftable', '-b', 'main', probeDir], { stdio: 'pipe' })
    return true
  } catch {
    return false
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true })
  }
}

test(
  'concurrent tasks isolate multi-repo edits in .agents/worktrees, retain gitignored files on cleanup, and recover incomplete/cleaned checkouts on resume',
  { timeout: DSH_TIMEOUT_MS * 3 },
  async (t) => {
    let task1WtA = ''
    let task1BranchA = ''
    let task1WtB = ''
    let task2WtA = ''
    let userRecheckoutObserved = false
    let decideError: unknown = null
    let resolveTask1Ready!: () => void
    const task1Ready = new Promise<void>(resolve => { resolveTask1Ready = resolve })

    const { dshHome, userData, workspace, events, llm, bridge } = await startHarness(t, {
      decideFirst: routeFixtureTools((raw: RawRequest) => {
        if (!(raw.tools ?? []).length) return null
        try {
        // Background daily-note / Dream LLM extraction calls carry no agent tools and summarize completed turns.
        if (!raw.tools?.length) return null
        const texts = userTexts(raw)
        const uses = toolUses(raw)
        const results = toolResults(raw)

        // ── Scenario A: Task 1 (plain file allowed, primary file mutations denied, multi-repo worktrees isolated)
        if (
          texts.includes('TASK_ONE_WORK')
          && !texts.includes('TASK_ONE_USER_RECHECKOUT')
          && !texts.includes('TASK_ONE_RESUME')
          && !texts.includes('TASK_ONE_REBASE_CONFLICT')
          && !texts.includes('TASK_ONE_BRANCH_OCCUPIED')
          && !texts.includes('TASK_ONE_READONLY_GUARD')
          && !texts.includes('TASK_ONE_APPROVAL_WINDOW_RACE')
        ) {
          const step = uses.length
          if (step === 0) {
            assert.ok(raw.tools.some(tool => tool.name === 'prepare_worktree'))
            assert.ok(!raw.tools.some(tool => tool.name === 'working_directory'))
            const prompt = JSON.stringify(raw.system ?? '')
            assert.match(prompt, /prepare_worktree/)
            assert.doesNotMatch(prompt, /working_directory/)
            return { tool: { name: 'write', input: { file_path: 'notes/plain.md', content: 'plain note\n' } } }
          }
          if (step === 1) {
            return { tool: { name: 'read', input: { file_path: 'repo-a/src/app.ts' } } }
          }
          if (step === 2) {
            return { tool: { name: 'edit', input: { file_path: 'repo-a/src/app.ts', old_string: 'v0', new_string: 'hijack' } } }
          }
          if (step === 3) {
            assert.equal(results.at(-1)?.isError, true, 'direct edit on primary checkout must be denied')
            assert.match(results.at(-1)?.text ?? '', /prepare_worktree/)
            // Attempt write creating nested missing-parent file on primary checkout -> must also be denied
            return { tool: { name: 'write', input: { file_path: 'repo-a/src/nested/deep/new-mod.ts', content: 'export const nested = 1\n' } } }
          }
          if (step === 4) {
            assert.equal(results.at(-1)?.isError, true, 'write on primary checkout missing nested dir must be denied')
            assert.match(results.at(-1)?.text ?? '', /prepare_worktree/)
            return { tool: { name: 'prepare_worktree', input: { repo: 'repo-a', name: 'feat-alpha' } } }
          }
          if (step === 5) {
            const created = JSON.parse(results.at(-1)!.text) as { worktreePath: string; branch: string; reused: boolean }
            assert.equal(created.reused, false)
            task1WtA = created.worktreePath
            task1BranchA = created.branch
            resolveTask1Ready()
            // Second call on same repo in same session -> idempotent reuse
            return { tool: { name: 'prepare_worktree', input: { repo: 'repo-a', name: 'feat-alpha' } } }
          }
          if (step === 6) {
            const reused = JSON.parse(results.at(-1)!.text) as { worktreePath: string; reused: boolean }
            assert.equal(reused.reused, true)
            assert.equal(reused.worktreePath, task1WtA)
            return { tool: { name: 'read', input: { file_path: path.join(task1WtA, 'src/app.ts') } } }
          }
          if (step === 7) {
            return {
              tool: {
                name: 'edit',
                input: { file_path: path.join(task1WtA, 'src/app.ts'), old_string: 'v0', new_string: 'from-task-1' },
              },
            }
          }
          if (step === 8) {
            assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
            // write adding nested missing-parent file inside owned worktree -> allowed
            return {
              tool: {
                name: 'write',
                input: { file_path: path.join(task1WtA, 'src/nested/deep/new-mod.ts'), content: 'export const nested = "ok"\n' },
              },
            }
          }
          if (step === 9) {
            assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
            // Acquire second repository repo-b in the same session
            return { tool: { name: 'prepare_worktree', input: { repo: 'repo-b', name: 'feat-beta' } } }
          }
          if (step === 10) {
            const createdB = JSON.parse(results.at(-1)!.text) as { worktreePath: string }
            task1WtB = createdB.worktreePath
            // Write ONLY a gitignored file (`nested/secret.local` matched by `*.local` in repo-b/.gitignore)
            return { tool: { name: 'write', input: { file_path: path.join(task1WtB, 'nested/secret.local'), content: 'keep-me\n' } } }
          }
          assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
          return { text: `task1 done: ${task1BranchA}` }
        }

        // ── Scenario B: Task 2 runs CONCURRENTLY with Task 1, calls same-name prepare_worktree, blocked from touching task1's worktree
        if (texts.includes('TASK_TWO_WORK')) {
          const step = uses.length
          if (step === 0) {
            return { tool: { name: 'prepare_worktree', input: { repo: 'repo-a', name: 'feat-alpha' } } }
          }
          if (step === 1) {
            const created = JSON.parse(results.at(-1)!.text) as { worktreePath: string; reused: boolean }
            assert.equal(created.reused, false)
            task2WtA = created.worktreePath
            return {
              waitFor: task1Ready,
              tool: { name: 'write', input: { file_path: path.join(task1WtA || path.join(workspace, 'repo-a/intrude.txt'), 'intrude.txt'), content: 'bad' } },
            }
          }
          // Wait: `answer.tool.input` is evaluated before `waitFor`, so if task1WtA wasn't set at step===1 entry, test intrude after wait!
          if (step === 2) {
            assert.equal(results.at(-1)?.isError, true, 'writing into primary or sibling checkout must be denied')
            return { tool: { name: 'write', input: { file_path: path.join(task1WtA, 'intrude-sibling.txt'), content: 'bad' } } }
          }
          if (step === 3) {
            assert.equal(results.at(-1)?.isError, true, 'writing into sibling task worktree must be denied')
            assert.ok((results.at(-1)?.text ?? '').includes(task2WtA), 'denial maps back to caller own worktree')
            return { tool: { name: 'read', input: { file_path: path.join(task2WtA, 'src/app.ts') } } }
          }
          if (step === 4) {
            return {
              tool: {
                name: 'edit',
                input: { file_path: path.join(task2WtA, 'src/app.ts'), old_string: 'v0', new_string: 'from-task-2-dirty' },
              },
            }
          }
          return { text: 'task2 done dirty' }
        }

        // ── Scenario C: Main conversation invokes cleanup_worktrees via routed app_action
        if (texts.includes('请清理空闲工作树') && !(raw.tools ?? []).some(tool => tool.name === 'prepare_worktree')) {
          const cleaned = uses.some(u => u.name === 'cleanup_worktrees')
          if (!cleaned) {
            return { tool: { name: 'cleanup_worktrees', input: {} } }
          }
          return { text: `清理结果：${results.at(-1)?.text ?? ''}` }
        }

        // ── Scenario D1: Resumed Task 1 after user manually re-checked-out task1BranchA (no viva-ready marker, has user edits)
        if (texts.includes('TASK_ONE_USER_RECHECKOUT') && !texts.includes('TASK_ONE_RESUME')) {
          const readDraft = uses.some(u => u.name === 'read' && String(u.input.file_path ?? '').endsWith('user-draft.txt'))
          if (!readDraft) {
            return { tool: { name: 'read', input: { file_path: path.join(task1WtA, 'user-draft.txt') } } }
          }
          assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
          assert.match(results.at(-1)?.text ?? '', /precious-user-work/)
          userRecheckoutObserved = true
          return { text: `用户重检出保留：${results.at(-1)?.text ?? ''}` }
        }

        // ── Scenario D2: Resumed Task 1 reads its remembered worktreePath directly (auto-restored by agent/pre-step)
        if (texts.includes('TASK_ONE_RESUME') && !texts.includes('TASK_ONE_REBASE_CONFLICT') && !texts.includes('TASK_ONE_BRANCH_OCCUPIED')) {
          const readMod = uses.some(u => u.name === 'read' && String(u.input.file_path ?? '').endsWith('new-mod.ts'))
          if (!readMod) {
            return { tool: { name: 'read', input: { file_path: path.join(task1WtA, 'src/nested/deep/new-mod.ts') } } }
          }
          return { text: `恢复读取成功：${results.at(-1)?.text ?? ''}` }
        }

        // ── Scenario D2b: Mid-rebase detached HEAD conflict -> calling prepare_worktree reuses same worktree & allows resolving conflict
        if (texts.includes('TASK_ONE_REBASE_CONFLICT') && !texts.includes('TASK_ONE_BRANCH_OCCUPIED')) {
          const rebasePreps = uses.filter(u => u.name === 'prepare_worktree' && u.input.name === 'rebase-check').length
          if (rebasePreps === 0) {
            return { tool: { name: 'prepare_worktree', input: { repo: 'repo-a', name: 'rebase-check' } } }
          }
          if (uses.at(-1)?.name === 'prepare_worktree') {
            const reused = JSON.parse(results.at(-1)!.text) as { worktreePath: string; branch: string; reused: boolean }
            assert.equal(reused.reused, true, 'prepare_worktree must reuse owned worktree even while detached mid-rebase')
            assert.equal(reused.worktreePath, task1WtA)
            assert.equal(reused.branch, task1BranchA)
            return { tool: { name: 'read', input: { file_path: path.join(task1WtA, 'src/app.ts') } } }
          }
          const resolvedConflict = uses.some(u => u.name === 'write' && String(u.input.file_path ?? '').replaceAll('\\', '/').endsWith('src/app.ts'))
          if (!resolvedConflict) {
            return {
              tool: {
                name: 'write',
                input: { file_path: path.join(task1WtA, 'src/app.ts'), content: 'export const version = "resolved-rebase"\n' },
              },
            }
          }
          assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
          return { text: 'rebase 冲突期间复用并修改成功' }
        }

        // ── Scenario D3: Branch checked out in primary repo -> pre-step degrades gracefully with notice & suspends stale path write grant
        if (
          texts.includes('TASK_ONE_BRANCH_OCCUPIED')
          && !texts.includes('TASK_ONE_READONLY_GUARD')
          && !texts.includes('TASK_ONE_APPROVAL_WINDOW_RACE')
        ) {
          assert.match(texts, /【工作树恢复提示】/, 'agent receives diagnostic notice when branch is checked out elsewhere')
          const triedRetiredWrite = uses.some(u => u.name === 'write' && String(u.input.file_path ?? '').includes('retired-write.txt'))
          if (!triedRetiredWrite) {
            return { tool: { name: 'write', input: { file_path: path.join(task1WtA, 'retired-write.txt'), content: 'blocked' } } }
          }
          assert.equal(results.at(-1)?.isError, true, 'retired worktree path write authorization must be suspended')
          return { text: '分支被占用时已优雅降级回复' }
        }

        // ── Scenario D4: Resumed in `read-only` mode while task1WtB switched branch (`foreign`) and task1WtA is missing (`missing`)
        if (texts.includes('TASK_ONE_READONLY_GUARD') && !texts.includes('TASK_ONE_APPROVAL_WINDOW_RACE')) {
          assert.match(texts, /仅可查看（read-only）/, 'read-only restoration notice explains read-only mode')
          const triedForeignWrite = uses.some(u => u.name === 'write' && String(u.input.file_path ?? '').includes('foreign-hijack.txt'))
          if (!triedForeignWrite) {
            return {
              tool: {
                name: 'write',
                input: {
                  file_path: path.join(task1WtB, 'foreign-hijack.txt'),
                  content: 'hijack',
                  sandbox_permissions: 'workspace-write',
                  justification: 'attempt foreign write',
                },
              },
            }
          }
          const triedMissingWrite = uses.some(u => u.name === 'write' && String(u.input.file_path ?? '').includes('missing-hijack.txt'))
          if (!triedMissingWrite) {
            assert.equal(results.at(-1)?.isError, true, 'read-only resume must deny write to foreign-branch worktree')
            return {
              tool: {
                name: 'write',
                input: {
                  file_path: path.join(task1WtA, 'missing-hijack.txt'),
                  content: 'hijack',
                  sandbox_permissions: 'workspace-write',
                  justification: 'attempt missing write',
                },
              },
            }
          }
          assert.equal(results.at(-1)?.isError, true, 'read-only resume must deny write to missing worktree path')
          return { text: '只读模式外来与缺失工作树均已拦截' }
        }

        // ── Scenario D5: Healthy worktree passes pre-execute, waits on single-operation approval, branch changes mid-approval ->
        // post-approval `fs/write-intent` MUST re-verify identity and reject even after `allow-once`!
        if (texts.includes('TASK_ONE_APPROVAL_WINDOW_RACE')) {
          const triedRaceWrite = uses.some(u => u.name === 'write' && String(u.input.file_path ?? '').includes('approval-window-race.txt'))
          if (!triedRaceWrite) {
            return {
              tool: {
                name: 'write',
                input: {
                  file_path: path.join(task1WtA, 'approval-window-race.txt'),
                  content: 'blocked-after-approval\n',
                  sandbox_permissions: 'workspace-write',
                  justification: 'request single-operation write approval',
                },
              },
            }
          }
          assert.equal(results.at(-1)?.isError, true, 'post-approval fs/write-intent must reject write when branch changed during approval pause')
          assert.match(results.at(-1)?.text ?? '', /禁止直接修改/)
          return { text: '单次审批期间切换分支已被拦截' }
        }

        return null
        } catch (err) {
          decideError ??= err
          throw err
        }
      }),
    })

    const repoA = path.join(workspace, 'repo-a')
    const repoB = path.join(workspace, 'repo-b')
    initGitRepo(repoA, { 'src/app.ts': 'export const version = "v0"\n' })
    initGitRepo(repoB, { '.gitignore': '*.local\n', 'README.md': '# Repo B\n' })
    fs.mkdirSync(path.join(workspace, 'notes'), { recursive: true })

    const agent = bridge()
    const started = await agent.start()
    assert.equal(started.mode, 'live', JSON.stringify(started))
    await agent.prompt('你好')

    // Verify main session prompt & tool boundaries
    const mainReq = (llm.requests as RawRequest[]).find(r => (r.tools ?? []).some(tool => tool.name === 'commit_route'))!
    const mainTools = (mainReq.tools ?? []).map(tool => tool.name)
    assert.equal(mainTools.includes('cleanup_worktrees'), true, 'main session can call cleanup_worktrees')
    assert.equal(mainTools.includes('prepare_worktree'), false, 'main session never sees prepare_worktree')
    assert.doesNotMatch(JSON.stringify(mainReq.system), /工作区代码仓写隔离规则/, 'worktree task prompt omitted on main session')

    // Run Task 1 and Task 2 TRULY CONCURRENTLY
    const t1 = await agent.startTask()
    const t2 = await agent.startTask()
    assert.ok(t1.ok && t1.taskId && t2.ok && t2.taskId)

    await Promise.all([
      agent.promptTask(t1.taskId, 'TASK_ONE_WORK'),
      agent.promptTask(t2.taskId, 'TASK_TWO_WORK'),
    ])
    if (decideError) throw decideError
    assert.notEqual(task1WtB, '', 'Task 1 acquired second repo worktree')

    // Verify task session received the worktree prompt section
    const taskReq = (llm.requests as RawRequest[]).find(r => userTexts(r).includes('TASK_ONE_WORK'))!
    assert.match(JSON.stringify(taskReq.system), /工作区代码仓写隔离规则/)

    // Verify plain non-git file succeeded and primary checkouts were never modified
    assert.equal(fs.readFileSync(path.join(workspace, 'notes/plain.md'), 'utf8'), 'plain note\n')
    assert.equal(fs.readFileSync(path.join(repoA, 'src/app.ts'), 'utf8'), 'export const version = "v0"\n')
    assert.equal(fs.existsSync(path.join(repoA, 'src/nested/deep/new-mod.ts')), false)
    assert.notEqual(task1WtA, task2WtA, 'concurrent tasks receive distinct worktrees')
    assert.equal(fs.readFileSync(path.join(repoA, '.agents/worktrees/.gitignore'), 'utf8'), '*\n')
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: repoA, encoding: 'utf8' }).trim(),
      '',
      'primary checkout git status stays completely clean',
    )

    // Commit Task 1's changes on repo-a, leaving Task 2's repo-a worktree dirty (unstaged edit)
    // and Task 1's repo-b worktree containing ONLY a gitignored file (`nested/secret.local`).
    const gitCommitAll = (cwd: string, msg: string) => {
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Task1',
        GIT_AUTHOR_EMAIL: 'task1@example.com',
        GIT_COMMITTER_NAME: 'Task1',
        GIT_COMMITTER_EMAIL: 'task1@example.com',
      }
      execFileSync('git', ['add', '-A'], { cwd, env })
      execFileSync('git', ['commit', '-m', msg], { cwd, env })
    }
    gitCommitAll(task1WtA, 'feat: task 1 isolated change')

    // Close Task 1 before cleanup so task1WtB is a cold session's worktree with ONLY a gitignored file
    await agent.closeTask(t1.taskId)

    // Trigger cleanup_worktrees from the MAIN conversation!
    const beforeCleanupEvents = events.length
    await agent.prompt('请清理空闲工作树')
    const cleanupReply = replies(events.slice(beforeCleanupEvents)).join('')
    assert.match(cleanupReply, /清理结果：/)

    // Clean worktree (task1WtA) was removed from disk, while its Git branch & commit survive!
    assert.equal(fs.existsSync(task1WtA), false, `clean idle worktree directory removed: ${cleanupReply}`)
    const branchLog = execFileSync('git', ['log', '-1', '--format=%s', task1BranchA], { cwd: repoA, encoding: 'utf8' }).trim()
    assert.equal(branchLog, 'feat: task 1 isolated change', 'committed task branch is preserved')

    // Dirty modified worktree (task2WtA) AND cold gitignored-only worktree (task1WtB) were BOTH safely retained!
    assert.equal(fs.existsSync(task2WtA), true, 'dirty modified worktree retained')
    assert.match(fs.readFileSync(path.join(task2WtA, 'src/app.ts'), 'utf8'), /from-task-2-dirty/)
    assert.equal(fs.existsSync(task1WtB), true, `cold worktree containing gitignored file is retained: ${cleanupReply}`)
    assert.equal(fs.readFileSync(path.join(task1WtB, 'nested/secret.local'), 'utf8'), 'keep-me\n')

    // Case 1 (P1-1 regression): User manually re-checks-out task1BranchA at task1WtA (no viva-ready) and makes local edits.
    // Resuming Task 1 MUST preserve user's uncommitted & untracked files untouched!
    execFileSync('git', ['worktree', 'add', '--', task1WtA, task1BranchA], { cwd: repoA })
    fs.writeFileSync(path.join(task1WtA, 'user-draft.txt'), 'precious-user-work\n', 'utf8')
    fs.writeFileSync(path.join(task1WtA, 'src/app.ts'), 'export const version = "user-manual-edit"\n', 'utf8')

    const resumedUser = await agent.resumeTask({ taskId: t1.taskId, cwd: workspace })
    assert.equal(resumedUser.ok, true)
    await agent.promptTask(t1.taskId, 'TASK_ONE_USER_RECHECKOUT')
    if (decideError) throw decideError
    assert.equal(userRecheckoutObserved, true, 'Scenario D1 actually executed TASK_ONE_USER_RECHECKOUT branch')
    assert.equal(fs.readFileSync(path.join(task1WtA, 'user-draft.txt'), 'utf8'), 'precious-user-work\n')
    assert.equal(fs.readFileSync(path.join(task1WtA, 'src/app.ts'), 'utf8'), 'export const version = "user-manual-edit"\n')

    // Now remove user's manual checkout cleanly so task1WtA is missing again (the normal post-cleanup state)
    await agent.closeTask(t1.taskId)
    fs.unlinkSync(path.join(task1WtA, 'user-draft.txt'))
    execFileSync('git', ['checkout', '--', 'src/app.ts'], { cwd: task1WtA })
    execFileSync('git', ['worktree', 'remove', '--', task1WtA], { cwd: repoA })

    // Case 2: Resume Task 1 ("接着问"): agent/pre-step automatically restores missing task1WtA from task1BranchA!
    const resumed = await agent.resumeTask({ taskId: t1.taskId, cwd: workspace })
    assert.equal(resumed.ok, true)
    await agent.promptTask(t1.taskId, 'TASK_ONE_RESUME')
    if (decideError) throw decideError

    assert.equal(fs.existsSync(task1WtA), true, 'cleaned worktree automatically restored on resume pre-step')
    assert.match(fs.readFileSync(path.join(task1WtA, 'src/app.ts'), 'utf8'), /from-task-1/)
    assert.match(fs.readFileSync(path.join(task1WtA, 'src/nested/deep/new-mod.ts'), 'utf8'), /nested = "ok"/)

    // Case 2b: Start a conflicting `git rebase main` inside task1WtA (detached HEAD with rebase-merge/head-name);
    // calling `prepare_worktree` again must reuse task1WtA (`reused: true`) and allow resolving the conflict!
    fs.writeFileSync(path.join(repoA, 'src/app.ts'), 'export const version = "main-conflict"\n', 'utf8')
    gitCommitAll(repoA, 'feat: conflicting main commit')
    assert.throws(() => execFileSync('git', ['rebase', 'main'], { cwd: task1WtA, stdio: 'pipe' }), 'rebase stops on conflict')
    await agent.promptTask(t1.taskId, 'TASK_ONE_REBASE_CONFLICT')
    if (decideError) throw decideError
    assert.equal(fs.readFileSync(path.join(task1WtA, 'src/app.ts'), 'utf8'), 'export const version = "resolved-rebase"\n')
    execFileSync('git', ['rebase', '--abort'], { cwd: task1WtA })

    // Case 3 (Round 3 P1-4 regression): Remove task1WtA and check out task1BranchA in primary repoA;
    // resuming Task 1 must NOT brick the task — it delivers a notice, suspends write grant on task1WtA, and completes the turn.
    await agent.closeTask(t1.taskId)
    execFileSync('git', ['worktree', 'remove', '--', task1WtA], { cwd: repoA })
    execFileSync('git', ['checkout', task1BranchA], { cwd: repoA })

    const resumedOccupied = await agent.resumeTask({ taskId: t1.taskId, cwd: workspace })
    assert.equal(resumedOccupied.ok, true)
    await agent.promptTask(t1.taskId, 'TASK_ONE_BRANCH_OCCUPIED')
    if (decideError) throw decideError
    assert.equal(fs.existsSync(path.join(task1WtA, 'retired-write.txt')), false)

    // Case 4 (Round 10 P1 regression): Switch `repoA` back to `main` (leaving `task1WtA` missing on disk) and switch
    // `task1WtB` onto another branch (`foreign-branch`), then rewrite profile to `read-only` (matching `main.ts`) with `allow: true`.
    // Resuming Task 1 in `read-only` mode MUST still inspect checkout identity and deny writes to both `task1WtB` and `task1WtA`!
    await agent.closeTask(t1.taskId)
    await agent.dispose()
    execFileSync('git', ['checkout', 'main'], { cwd: repoA })
    execFileSync('git', ['checkout', '-b', 'foreign-branch'], { cwd: task1WtB })

    const roResolved = resolvePlugins({ codeRoot: ROOT, userData, dshVersion: installedDshVersion(ROOT), permission: 'read-only' })
    ensureDshProfile({ dshHome, profile: DSH_PROFILE, plugins: roResolved.plugins, persona: PERSONA })
    const readOnlyAgent = bridge()
    await readOnlyAgent.start()
    const resumedReadOnly = await readOnlyAgent.resumeTask({ taskId: t1.taskId, cwd: workspace })
    assert.equal(resumedReadOnly.ok, true)
    await readOnlyAgent.promptTask(t1.taskId, 'TASK_ONE_READONLY_GUARD')
    if (decideError) throw decideError
    assert.equal(fs.existsSync(path.join(task1WtB, 'foreign-hijack.txt')), false, 'foreign checkout untouched in read-only mode')
    assert.equal(fs.existsSync(path.join(task1WtA, 'missing-hijack.txt')), false, 'missing worktree path untouched in read-only mode')

    // Case 5 (Round 11 & Round 12 P1 regression): Re-create `task1WtA` on `task1BranchA` and pause a `git rebase main`
    // (detached HEAD with `rebase-merge/head-name` = `refs/heads/${task1BranchA}`, staged clean so `git checkout -b` is allowed).
    // Wait for the real escalation permission card while `task1WtA` is healthy mid-rebase, switch `task1WtA` onto another
    // symbolic branch DURING the approval pause (which leaves `rebase-merge/head-name` intact!), then approve `allow-once` —
    // post-approval `fs/write-intent` MUST reject despite `rebase-merge/head-name` still naming `task1BranchA`!
    await readOnlyAgent.closeTask(t1.taskId)
    await readOnlyAgent.dispose()
    execFileSync('git', ['worktree', 'add', '--', task1WtA, task1BranchA], { cwd: repoA })
    assert.throws(() => execFileSync('git', ['rebase', 'main'], { cwd: task1WtA, stdio: 'pipe' }), 'rebase pauses on conflict')
    execFileSync('git', ['checkout', '--ours', 'src/app.ts'], { cwd: task1WtA })
    execFileSync('git', ['add', 'src/app.ts'], { cwd: task1WtA })

    const raceAgent = bridge()
    await raceAgent.start()
    const resumedRace = await raceAgent.resumeTask({ taskId: t1.taskId, cwd: workspace })
    assert.equal(resumedRace.ok, true)

    const beforeRaceEvents = events.length
    const pendingRaceTurn = raceAgent.promptTask(t1.taskId, 'TASK_ONE_APPROVAL_WINDOW_RACE')
    const permEvent = await eventually(() =>
      events.slice(beforeRaceEvents).find(e => e.type === 'permission' && typeof e.requestId === 'string'),
    )
    assert.ok(permEvent && typeof permEvent.requestId === 'string', 'escalation approval card appeared while mid-rebase worktree was healthy')

    // User switches to another branch while paused mid-rebase (`rebase-merge/head-name` stays on `task1BranchA`!), then clicks "allow-once"
    execFileSync('git', ['checkout', '-b', 'switched-mid-rebase-approval'], { cwd: task1WtA })
    raceAgent.respondPermission(permEvent.requestId, 'allow-once')
    await pendingRaceTurn
    if (decideError) throw decideError
    assert.equal(fs.existsSync(path.join(task1WtA, 'approval-window-race.txt')), false, 'switched branch untouched after allow-once')
  },
)

test(
  'cleanup_worktrees retains submodule checkouts, in-progress merge/cherry-pick state, and supports Git reftable repositories',
  { timeout: DSH_TIMEOUT_MS * 2 },
  async (t) => {
    let wtUninit = ''
    let wtInit = ''
    let wtAutostash = ''
    let wtNotesMerge = ''
    let wtReftableClean = ''
    let wtReftableCp = ''
    let hasReftable = false
    let decideError: unknown = null

    const { workspace, events, bridge } = await startHarness(t, {
      decideFirst: routeFixtureTools((raw: RawRequest) => {
        if (!(raw.tools ?? []).length) return null
        try {
          const texts = userTexts(raw)
          const uses = toolUses(raw)
          const results = toolResults(raw)

          if (texts.includes('PREPARE_SUBMOD_WT') && !texts.includes('FOLLOWUP_REFTABLE_WT')) {
            if (uses.length === 0) {
              // Attempt creating a brand-new file inside a --separate-git-dir metadata directory (not blocked by read-before-write)
              return { tool: { name: 'write', input: { file_path: 'sep-git-meta/hooks/injected-hook', content: '#!/bin/sh\n' } } }
            }
            if (uses.length === 1) {
              assert.equal(results.at(-1)?.isError, true, 'separate-git-dir new file write must be denied')
              assert.match(results.at(-1)?.text ?? '', /独立 Git 元数据目录/, 'rejected specifically by viva-worktree admin-dir guard')
              // Also verify symlinked objects/refs separate Git admin directory
              return { tool: { name: 'write', input: { file_path: 'sym-git-meta/hooks/injected-hook', content: '#!/bin/sh\n' } } }
            }
            if (uses.length === 2) {
              assert.equal(results.at(-1)?.isError, true, 'symlinked objects/refs git admin dir write must be denied')
              assert.match(results.at(-1)?.text ?? '', /独立 Git 元数据目录/)
              return { tool: { name: 'prepare_worktree', input: { repo: 'super-uninit', name: 'sub-uninit' } } }
            }
            if (uses.length === 3) {
              wtUninit = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
              return { tool: { name: 'prepare_worktree', input: { repo: 'super-init', name: 'sub-init' } } }
            }
            if (uses.length === 4) {
              wtInit = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
              return { tool: { name: 'prepare_worktree', input: { repo: 'merge-autostash-repo', name: 'merge-as' } } }
            }
            if (uses.length === 5) {
              wtAutostash = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
              return { tool: { name: 'prepare_worktree', input: { repo: 'notes-merge-repo', name: 'notes-wt' } } }
            }
            if (uses.length === 6) {
              wtNotesMerge = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
              if (!hasReftable) return { text: 'prepared without reftable' }
              return { tool: { name: 'prepare_worktree', input: { repo: 'reftable-clean', name: 'rt-clean' } } }
            }
            if (uses.length === 7) {
              wtReftableClean = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
              return { tool: { name: 'prepare_worktree', input: { repo: 'reftable-cp', name: 'rt-cp' } } }
            }
            wtReftableCp = (JSON.parse(results.at(-1)!.text) as { worktreePath: string }).worktreePath
            return { text: 'prepared all including reftable' }
          }

          if (texts.includes('FOLLOWUP_REFTABLE_WT')) {
            assert.doesNotMatch(texts, /【工作树恢复提示】/, 'reftable HEAD stub must not trigger false foreign-worktree warning')
            const reusedCalls = uses.filter(u => u.name === 'prepare_worktree' && u.input.name === 'rt-cp-reuse').length
            if (reusedCalls === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'reftable-cp', name: 'rt-cp-reuse' } } }
            }
            if (uses.at(-1)?.name === 'prepare_worktree') {
              const reused = JSON.parse(results.at(-1)!.text) as { worktreePath: string; reused: boolean }
              assert.equal(reused.reused, true, 'reftable worktree must be reused across turns')
              assert.equal(reused.worktreePath, wtReftableCp)
              return { tool: { name: 'write', input: { file_path: path.join(wtReftableCp, 'followup.txt'), content: 'reftable-write-ok\n' } } }
            }
            assert.equal(results.at(-1)?.isError, false, results.at(-1)?.text)
            return { text: 'reftable followup ok' }
          }

          if (texts.includes('CLEAN_CONFIG_WORKTREE') && !texts.includes('CLEAN_NOTES_AFTER_COMMIT') && !(raw.tools ?? []).some(tool => tool.name === 'prepare_worktree')) {
            const cfgCleaned = uses.filter(u => u.name === 'cleanup_worktrees' && u.input.repo === 'notes-merge-repo').length
            if (cfgCleaned === 0) {
              return { tool: { name: 'cleanup_worktrees', input: { repo: 'notes-merge-repo' } } }
            }
            return { text: `config保留结果：${results.at(-1)?.text ?? ''}` }
          }

          if (texts.includes('CLEAN_NOTES_AFTER_COMMIT') && !(raw.tools ?? []).some(tool => tool.name === 'prepare_worktree')) {
            const notesCleaned = uses.filter(u => u.name === 'cleanup_worktrees' && u.input.repo === 'notes-merge-repo').length
            // Account for the earlier `CLEAN_CONFIG_WORKTREE` call in the main session history
            if (notesCleaned < 2) {
              return { tool: { name: 'cleanup_worktrees', input: { repo: 'notes-merge-repo' } } }
            }
            return { text: `notes提交后清理结果：${results.at(-1)?.text ?? ''}` }
          }

          if (texts.includes('CLEAN_SUBMOD_WT') && !(raw.tools ?? []).some(tool => tool.name === 'prepare_worktree')) {
            const count = uses.filter(u => u.name === 'cleanup_worktrees').length
            if (count === 0) {
              return { tool: { name: 'cleanup_worktrees', input: {} } }
            }
            return { text: `子模块清理结果：${results.at(-1)?.text ?? ''}` }
          }
          return null
        } catch (err) {
          decideError ??= err
          throw err
        }
      }),
    })

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_ALLOW_PROTOCOL: 'file',
    }
    hasReftable = supportsReftable(path.join(workspace, '.reftable-probe'))

    const childRepo = path.join(workspace, 'child-lib')
    initGitRepo(childRepo, { 'lib.ts': 'export const lib = 1\n' })

    const superUninit = path.join(workspace, 'super-uninit')
    initGitRepo(superUninit, { 'index.ts': 'export const root = 1\n' })
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', childRepo, 'vendor/child'], { cwd: superUninit, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: superUninit, env: gitEnv })

    const superInit = path.join(workspace, 'super-init')
    initGitRepo(superInit, { 'index.ts': 'export const root = 2\n' })
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', childRepo, 'vendor/child'], { cwd: superInit, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'add submodule'], { cwd: superInit, env: gitEnv })

    const mergeRepo = path.join(workspace, 'merge-autostash-repo')
    initGitRepo(mergeRepo, { 'conflict.ts': 'export const c = "base"\n', 'note.txt': 'orig\n' })

    const notesRepo = path.join(workspace, 'notes-merge-repo')
    const notesBaseOid = initGitRepo(notesRepo, { 'doc.txt': 'notes target\n' })
    execFileSync('git', ['notes', 'add', '-m', 'base-note'], { cwd: notesRepo, env: gitEnv })

    const reftableCleanRepo = path.join(workspace, 'reftable-clean')
    const reftableCpRepo = path.join(workspace, 'reftable-cp')
    if (hasReftable) {
      initGitRepo(reftableCleanRepo, { 'readme.txt': 'reftable clean\n' }, ['--ref-format=reftable'])
      initGitRepo(reftableCpRepo, { 'conflict.ts': 'export const rt = "base"\n' }, ['--ref-format=reftable'])
    }

    // Create a repository using --separate-git-dir inside the workspace, plus a symlinked objects/refs Git admin dir
    execFileSync('git', ['init', `--separate-git-dir=${path.join(workspace, 'sep-git-meta')}`, path.join(workspace, 'sep-repo')], { env: gitEnv })
    const symMeta = path.join(workspace, 'sym-git-meta')
    fs.mkdirSync(symMeta, { recursive: true })
    fs.writeFileSync(path.join(symMeta, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    fs.symlinkSync(path.join(workspace, 'sep-git-meta/objects'), path.join(symMeta, 'objects'), 'dir')
    fs.symlinkSync(path.join(workspace, 'sep-git-meta/refs'), path.join(symMeta, 'refs'), 'dir')

    const agent = bridge()
    await agent.start()
    const task = await agent.startTask()
    assert.ok(task.ok && task.taskId)
    await agent.promptTask(task.taskId, 'PREPARE_SUBMOD_WT')
    if (decideError) throw decideError
    if (hasReftable) {
      await agent.promptTask(task.taskId, 'FOLLOWUP_REFTABLE_WT')
      if (decideError) throw decideError
      assert.equal(fs.readFileSync(path.join(wtReftableCp, 'followup.txt'), 'utf8'), 'reftable-write-ok\n')
    }
    await agent.closeTask(task.taskId)

    // 1. Uninitialized submodule directory inside wtUninit contains an unversioned user file (git status on superproject ignores inside 160000 dir)
    fs.writeFileSync(path.join(wtUninit, 'vendor/child/untracked-inside-gitlink.txt'), 'do-not-delete\n', 'utf8')

    // 2. Initialized submodule inside wtInit configured with a filter that writes a sentinel file if `git status` recurses into it
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], { cwd: wtInit, env: gitEnv })
    const filterSentinel = path.join(workspace, 'submod-filter-ran.flag')
    const subCheckout = path.join(wtInit, 'vendor/child')
    fs.writeFileSync(path.join(subCheckout, '.gitattributes'), '*.ts filter=trap\n', 'utf8')
    execFileSync('git', ['add', '.gitattributes'], { cwd: subCheckout, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'attr'], { cwd: subCheckout, env: gitEnv })
    execFileSync('git', ['add', 'vendor/child'], { cwd: wtInit, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'bump submod'], { cwd: wtInit, env: gitEnv })
    execFileSync('git', ['config', 'filter.trap.clean', `sh -c 'echo hit > "${filterSentinel}"; cat'`], { cwd: subCheckout, env: gitEnv })
    // Touch lib.ts mtime so an unguarded recursive `git status` would re-run `filter.trap.clean`
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(subCheckout, 'lib.ts'), future, future)

    // 3. In-progress `git merge --autostash` resolved to HEAD (`git status --porcelain` is empty, while MERGE_HEAD & MERGE_AUTOSTASH exist)
    fs.writeFileSync(path.join(mergeRepo, 'conflict.ts'), 'export const c = "main-side"\n', 'utf8')
    execFileSync('git', ['add', 'conflict.ts'], { cwd: mergeRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'main conflict'], { cwd: mergeRepo, env: gitEnv })
    fs.writeFileSync(path.join(wtAutostash, 'conflict.ts'), 'export const c = "wt-side"\n', 'utf8')
    execFileSync('git', ['add', 'conflict.ts'], { cwd: wtAutostash, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'wt conflict'], { cwd: wtAutostash, env: gitEnv })
    fs.writeFileSync(path.join(wtAutostash, 'note.txt'), 'autostashed-local-edit\n', 'utf8')
    assert.throws(() => execFileSync('git', ['merge', '--autostash', 'main'], { cwd: wtAutostash, env: gitEnv, stdio: 'pipe' }))
    execFileSync('git', ['checkout', '--ours', 'conflict.ts'], { cwd: wtAutostash, env: gitEnv })
    execFileSync('git', ['add', 'conflict.ts'], { cwd: wtAutostash, env: gitEnv })
    assert.equal(execFileSync('git', ['status', '--porcelain=v1'], { cwd: wtAutostash, encoding: 'utf8' }).trim(), '')

    // 3b. In-progress `git notes merge` conflict draft inside `<gitDir>/NOTES_MERGE_WORKTREE` (`git status --porcelain` is empty)
    execFileSync('git', ['notes', '--ref=other', 'add', '-m', 'other-note'], { cwd: wtNotesMerge, env: gitEnv })
    execFileSync('git', ['notes', 'add', '-f', '-m', 'wt-note'], { cwd: wtNotesMerge, env: gitEnv })
    assert.throws(() => execFileSync('git', ['notes', 'merge', 'other'], { cwd: wtNotesMerge, env: gitEnv, stdio: 'pipe' }))
    const rawNotesWorktree = execFileSync('git', ['rev-parse', '--git-path', 'NOTES_MERGE_WORKTREE'], { cwd: wtNotesMerge, encoding: 'utf8' }).trim()
    const notesWorktreeDir = path.resolve(wtNotesMerge, rawNotesWorktree)
    const notesDraftFile = path.join(notesWorktreeDir, notesBaseOid)
    fs.writeFileSync(notesDraftFile, 'resolved-notes-draft\n', 'utf8')
    assert.equal(execFileSync('git', ['status', '--porcelain=v1'], { cwd: wtNotesMerge, encoding: 'utf8' }).trim(), '')

    // 4. In `reftable-cp`, commit `followup.txt` + conflict on `wtReftableCp` and start a conflicting `git cherry-pick main`
    // resolved to HEAD (`git status --porcelain` is empty, while `CHERRY_PICK_HEAD` & `AUTO_MERGE` live inside reftable).
    if (hasReftable) {
      fs.writeFileSync(path.join(reftableCpRepo, 'conflict.ts'), 'export const rt = "main-cp"\n', 'utf8')
      execFileSync('git', ['add', 'conflict.ts'], { cwd: reftableCpRepo, env: gitEnv })
      execFileSync('git', ['commit', '-m', 'main cp'], { cwd: reftableCpRepo, env: gitEnv })
      fs.writeFileSync(path.join(wtReftableCp, 'conflict.ts'), 'export const rt = "wt-cp"\n', 'utf8')
      execFileSync('git', ['add', '-A'], { cwd: wtReftableCp, env: gitEnv })
      execFileSync('git', ['commit', '-m', 'wt cp'], { cwd: wtReftableCp, env: gitEnv })
      assert.throws(() => execFileSync('git', ['cherry-pick', 'main'], { cwd: wtReftableCp, env: gitEnv, stdio: 'pipe' }))
      execFileSync('git', ['checkout', '--ours', 'conflict.ts'], { cwd: wtReftableCp, env: gitEnv })
      execFileSync('git', ['add', 'conflict.ts'], { cwd: wtReftableCp, env: gitEnv })
      assert.equal(execFileSync('git', ['status', '--porcelain=v1'], { cwd: wtReftableCp, encoding: 'utf8' }).trim(), '')
    }

    const before = events.length
    await agent.prompt('CLEAN_SUBMOD_WT')
    if (decideError) throw decideError
    const reply = replies(events.slice(before)).join('')
    assert.match(reply, /子模块清理结果：/)
    const payloadJson = reply.slice(reply.indexOf('{'))
    const parsedCleanup = JSON.parse(payloadJson) as {
      removed: Array<{ repo: string }>
      skipped: Array<{ repo: string; reason: string }>
    }
    if (hasReftable) {
      assert.equal(parsedCleanup.removed.some(item => item.repo === 'reftable-clean'), true, reply)
      assert.equal(fs.existsSync(wtReftableClean), false, 'clean reftable worktree removed')
      assert.equal(parsedCleanup.skipped.some(item => item.repo === 'reftable-cp' && item.reason === 'dirty'), true, reply)
      assert.equal(fs.existsSync(wtReftableCp), true, `in-progress reftable cherry-pick worktree retained: ${reply}`)
    } else {
      assert.deepEqual(parsedCleanup.removed, [])
    }
    assert.equal(parsedCleanup.skipped.some(item => item.repo === 'super-uninit' && item.reason === 'dirty'), true, reply)
    assert.equal(parsedCleanup.skipped.some(item => item.repo === 'super-init' && item.reason === 'dirty'), true, reply)
    assert.equal(parsedCleanup.skipped.some(item => item.repo === 'merge-autostash-repo' && item.reason === 'dirty'), true, reply)
    assert.equal(parsedCleanup.skipped.some(item => item.repo === 'notes-merge-repo' && item.reason === 'dirty'), true, reply)

    // All dirty worktrees were skipped (`dirty`), local file in uninitialized submodule survived, submodule filter NEVER ran,
    // `git merge --abort` restores autostash, and `NOTES_MERGE_WORKTREE` draft survives for `git notes merge --commit`!
    assert.equal(fs.existsSync(wtUninit), true, `uninitialized submodule worktree retained: ${reply}`)
    assert.equal(fs.readFileSync(path.join(wtUninit, 'vendor/child/untracked-inside-gitlink.txt'), 'utf8'), 'do-not-delete\n')
    assert.equal(fs.existsSync(wtInit), true, `initialized submodule worktree retained: ${reply}`)
    assert.equal(fs.existsSync(filterSentinel), false, 'submodule clean filter must never execute during cleanup_worktrees')
    assert.equal(fs.existsSync(wtAutostash), true, `in-progress merge --autostash worktree retained: ${reply}`)
    execFileSync('git', ['merge', '--abort'], { cwd: wtAutostash, env: gitEnv })
    assert.equal(fs.readFileSync(path.join(wtAutostash, 'note.txt'), 'utf8'), 'autostashed-local-edit\n')

    assert.equal(fs.existsSync(wtNotesMerge), true, `in-progress notes merge worktree retained: ${reply}`)
    assert.equal(fs.readFileSync(notesDraftFile, 'utf8'), 'resolved-notes-draft\n')
    execFileSync('git', ['notes', 'merge', '--commit'], { cwd: wtNotesMerge, env: gitEnv })
    assert.equal(execFileSync('git', ['notes', 'show', notesBaseOid], { cwd: notesRepo, encoding: 'utf8' }).trim(), 'resolved-notes-draft')

    // Worktree-specific `config.worktree` (Round 12 P2) must also retain the worktree until removed!
    execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], { cwd: notesRepo, env: gitEnv })
    execFileSync('git', ['config', '--worktree', 'user.email', 'wt-only@example.com'], { cwd: wtNotesMerge, env: gitEnv })
    const beforeCfgClean = events.length
    await agent.prompt('CLEAN_CONFIG_WORKTREE')
    if (decideError) throw decideError
    const cfgReply = replies(events.slice(beforeCfgClean)).join('')
    const parsedCfgClean = JSON.parse(cfgReply.slice(cfgReply.indexOf('{'))) as {
      removed: unknown[]
      skipped: Array<{ repo: string; reason: string }>
    }
    assert.deepEqual(parsedCfgClean.removed, [])
    assert.equal(parsedCfgClean.skipped.some(item => item.repo === 'notes-merge-repo' && item.reason === 'dirty'), true, cfgReply)
    assert.equal(fs.existsSync(wtNotesMerge), true, 'worktree with config.worktree retained')

    const rawConfigWorktree = execFileSync('git', ['rev-parse', '--git-path', 'config.worktree'], { cwd: wtNotesMerge, encoding: 'utf8' }).trim()
    fs.unlinkSync(path.resolve(wtNotesMerge, rawConfigWorktree))

    // Once `config.worktree` is gone and `git notes merge --commit` finished (leaving an empty `NOTES_MERGE_WORKTREE/` dir), cleanup removes `wtNotesMerge`!
    const beforeNotesClean = events.length
    await agent.prompt('CLEAN_NOTES_AFTER_COMMIT')
    if (decideError) throw decideError
    const notesReply = replies(events.slice(beforeNotesClean)).join('')
    assert.match(notesReply, /notes提交后清理结果：/)
    const parsedNotesClean = JSON.parse(notesReply.slice(notesReply.indexOf('{'))) as { removed: Array<{ repo: string }> }
    assert.equal(parsedNotesClean.removed.some(item => item.repo === 'notes-merge-repo'), true, notesReply)
    assert.equal(fs.existsSync(wtNotesMerge), false, 'completed notes-merge worktree removed despite empty NOTES_MERGE_WORKTREE dir')
    assert.equal(execFileSync('git', ['notes', 'show', notesBaseOid], { cwd: notesRepo, encoding: 'utf8' }).trim(), 'resolved-notes-draft')
  },
)

test(
  'viva-worktree reuseBranch adopts dirty/ignored worktrees in place, fences superseded zombie sessions via viva-owner, rejects busy contention, re-materializes cleaned branches, and tracks same-session viva/* HEAD drift',
  { timeout: DSH_TIMEOUT_MS },
  async (t) => {
    let wtOrigin = ''
    let originBranch = ''
    let driftedBranch = ''
    let decideError: unknown = null
    let rogueResult: { text: string; isError: boolean } | undefined
    let contendResult: { text: string; isError: boolean } | undefined
    let notifyHolding!: () => void
    let releaseHold!: () => void
    const holdingEntered = new Promise<void>(resolve => { notifyHolding = resolve })
    const holdGate = new Promise<void>(resolve => { releaseHold = resolve })

    const { events, workspace, bridge } = await startHarness(t, {
      allow: true,
      decideFirst: routeFixtureTools((req: RawRequest) => {
        if (!(req.tools ?? []).length) return null
        try {
          const allUser = userTexts(req)
          const calls = toolUses(req)
          const results = toolResults(req)

          if (allUser.includes('CLEAN_REUSE_REPO')) {
            const routed = calls.some(c => c.name === 'commit_route')
            const cleaned = calls.some(c => c.name === 'cleanup_worktrees')
            if (!routed) {
              const id = allUser.match(/【请求 ID：([A-Za-z0-9-]+)】/)?.[1] ?? ''
              return {
                tool: {
                  name: 'commit_route',
                  input: {
                    requestId: id,
                    goals: [{ goal: '清理工作树', disposition: 'app_operation' }],
                    actions: [{ kind: 'app_action', operation: 'cleanup_worktrees' }],
                  },
                },
              }
            }
            if (!cleaned) return { tool: { name: 'cleanup_worktrees', input: { repo: 'repo' } } }
            return { text: `CLEANED:${results.at(-1)?.text ?? ''}` }
          }

          if (allUser.includes('ORIGIN_CREATE')) {
            if (calls.length === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo', name: 'feature-auth' } } }
            }
            if (calls.length === 1) {
              const parsed = JSON.parse(results[0]!.text) as { worktreePath: string; branch: string }
              wtOrigin = parsed.worktreePath
              originBranch = parsed.branch
              return {
                tool: {
                  name: 'write',
                  input: { file_path: path.join(wtOrigin, 'src/auth.ts'), content: 'export const auth = "v1-dirty"\n' },
                },
              }
            }
            return { text: 'ORIGIN_READY' }
          }

          if (allUser.includes('ROGUE_ADOPT')) {
            if (calls.length === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo', reuseBranch: originBranch } } }
            }
            rogueResult = results.at(-1)
            return { text: 'ROGUE_DENIED' }
          }

          if (allUser.includes('ADOPT_IN_PLACE')) {
            if (calls.length === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo', reuseBranch: originBranch } } }
            }
            if (calls.length === 1) {
              const parsed = JSON.parse(results[0]!.text) as { worktreePath: string; branch: string; reused: boolean }
              assert.equal(parsed.worktreePath, wtOrigin, 'adopted worktree in place without creating second directory')
              assert.equal(parsed.branch, originBranch)
              assert.equal(parsed.reused, true)
              return {
                tool: {
                  name: 'write',
                  input: { file_path: path.join(wtOrigin, 'src/adopted.ts'), content: 'export const adopted = true\n' },
                },
              }
            }
            return { text: 'ADOPTED_OK' }
          }

          if (allUser.includes('ZOMBIE_TRY_WRITE')) {
            // Superseded session wakes: pre-step notice must warn that worktree was adopted, and write must be denied!
            const stepCalls = calls.filter(c => c.name === 'write')
            if (stepCalls.length === 0) {
              assert.match(allUser, /已被后续接管会话复用/, 'superseded session receives viva-owner retirement notice')
              return {
                tool: {
                  name: 'write',
                  input: { file_path: path.join(wtOrigin, 'src/zombie.ts'), content: 'should-be-blocked\n' },
                },
              }
            }
            assert.equal(results.at(-1)?.isError, true, 'superseded zombie session write must be denied')
            return { text: 'ZOMBIE_FENCED' }
          }

          if (allUser.includes('ZOMBIE_AFTER_CLEANUP')) {
            // Even after `cleanup_worktrees` deleted `.git/worktrees/<id>`, `<commonDir>/viva-branch-owners/` still fences s1b!
            assert.match(allUser, /已被后续接管会话复用/, 'superseded session remains fenced after checkout directory cleanup')
            return { text: 'ZOMBIE_STILL_FENCED' }
          }

          if (allUser.includes('ADOPT_AFTER_CLEANUP') && !allUser.includes('HOLD_BUSY_BRANCH')) {
            const prepCalls = calls.filter(c => c.name === 'prepare_worktree')
            if (prepCalls.length === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo', reuseBranch: originBranch } } }
            }
            if (prepCalls.length === 1) {
              const parsed = JSON.parse(results.at(-1)!.text) as { worktreePath: string; branch: string; reused: boolean }
              assert.equal(parsed.branch, originBranch)
              assert.equal(parsed.reused, true)
              // Simulate accidental same-session `git checkout -b viva/sub-drift` inside its own worktree, then call prepare_worktree again!
              driftedBranch = 'viva/sub-drift-branch'
              execFileSync('git', ['checkout', '-b', driftedBranch], { cwd: parsed.worktreePath })
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo' } } }
            }
            const parsedDrift = JSON.parse(results.at(-1)!.text) as { worktreePath: string; branch: string; reused: boolean }
            assert.equal(parsedDrift.branch, driftedBranch, 'same-session viva/* HEAD drift updates record in place')
            assert.equal(parsedDrift.reused, true)
            return { text: 'REMATERIALIZED_AND_DRIFT_HANDLED' }
          }

          if (allUser.includes('HOLD_BUSY_BRANCH')) {
            notifyHolding()
            return { text: 'HELD_DONE', waitFor: holdGate }
          }

          if (allUser.includes('CONTEND_BUSY_BRANCH')) {
            if (calls.length === 0) {
              return { tool: { name: 'prepare_worktree', input: { repo: 'repo', reuseBranch: driftedBranch } } }
            }
            contendResult = results.at(-1)
            return { text: 'CONTENTION_REJECTED' }
          }

          return null
        } catch (err) {
          decideError ??= err
          throw err
        }
      }),
    })

    const repo = path.join(workspace, 'repo')
    initGitRepo(repo, { '.gitignore': 'node_modules/\n', 'src/index.ts': 'export const ok = 1\n' })

    const agent = bridge()
    await agent.start()
    await agent.prompt('你好')

    const s1 = await agent.startTask()
    assert.ok(s1.ok && s1.taskId)
    await agent.promptTask(s1.taskId, 'ORIGIN_CREATE')
    if (decideError) throw decideError

    // Put a gitignored build cache file inside wtOrigin as well: in-place adoption must keep BOTH dirty & gitignored files!
    fs.mkdirSync(path.join(wtOrigin, 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(wtOrigin, 'node_modules/cache.txt'), 'keep-cache\n', 'utf8')

    // Unauthorized session without host `adoptWorktrees` grant CANNOT hijack `originBranch`!
    const sRogue = await agent.startTask()
    assert.ok(sRogue.ok && sRogue.taskId)
    await agent.promptTask(sRogue.taskId, 'ROGUE_ADOPT')
    if (decideError) throw decideError
    assert.equal(rogueResult?.isError, true, `unauthorized reuseBranch must fail, got: ${JSON.stringify(rogueResult)}`)
    assert.match(rogueResult?.text ?? '', /未被宿主授权接管隔离分支/)
    await agent.closeTask(sRogue.taskId)

    // Authorized session s2 is created, then CLOSED and RESUMED BEFORE calling `prepare_worktree` (simulating restart right after handoff commit!):
    // `plugin:viva-host/adopt-worktrees` persisted in s2's session log must restore s2's adoption grant on `resumeTask`!
    const s2 = await agent.startTask({
      adoptWorktrees: { previousSessionId: s1.taskId, branches: [originBranch] },
    })
    assert.ok(s2.ok && s2.taskId)
    await agent.closeTask(s2.taskId)
    const s2Resumed = await agent.resumeTask({ taskId: s2.taskId, cwd: workspace })
    assert.equal(s2Resumed.ok, true, 'replacement session resumes cleanly before first prepare_worktree')
    await agent.promptTask(s2.taskId, 'ADOPT_IN_PLACE')
    if (decideError) throw decideError

    assert.equal(fs.readFileSync(path.join(wtOrigin, 'src/auth.ts'), 'utf8'), 'export const auth = "v1-dirty"\n')
    assert.equal(fs.readFileSync(path.join(wtOrigin, 'node_modules/cache.txt'), 'utf8'), 'keep-cache\n')
    assert.equal(fs.readFileSync(path.join(wtOrigin, 'src/adopted.ts'), 'utf8'), 'export const adopted = true\n')

    // Zombie s1 wakes up and tries to write into wtOrigin -> fenced by viva-owner!
    await agent.promptTask(s1.taskId, 'ZOMBIE_TRY_WRITE')
    if (decideError) throw decideError
    assert.equal(fs.existsSync(path.join(wtOrigin, 'src/zombie.ts')), false)

    // Create authorized session s1b so we can verify durable `<commonDir>/viva-branch-owners/` fencing EVEN AFTER `cleanup_worktrees` deletes the checkout directory!
    const s1b = await agent.startTask({
      adoptWorktrees: { previousSessionId: s2.taskId, branches: [originBranch] },
    })
    assert.ok(s1b.ok && s1b.taskId)
    await agent.promptTask(s1b.taskId, 'ADOPT_IN_PLACE')
    if (decideError) throw decideError

    // Commit everything in wtOrigin, remove node_modules cache, close s1 & s2 (keep s1b open!), run cleanup_worktrees -> directory removed, branch kept!
    fs.rmSync(path.join(wtOrigin, 'node_modules'), { recursive: true, force: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['add', '-A'], { cwd: wtOrigin, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'feat: adopted work'], { cwd: wtOrigin, env: gitEnv })
    await agent.closeTask(s1.taskId)
    await agent.closeTask(s2.taskId)

    await agent.prompt('CLEAN_REUSE_REPO')
    if (decideError) throw decideError
    assert.equal(fs.existsSync(wtOrigin), false, 'clean worktree removed by cleanup_worktrees')

    // Authorized session s3 adopts originBranch after directory cleanup -> re-materializes checkout on originBranch, and handles same-session drift!
    const s3 = await agent.startTask({
      adoptWorktrees: { previousSessionId: s1b.taskId, branches: [originBranch] },
    })
    assert.ok(s3.ok && s3.taskId)
    await agent.promptTask(s3.taskId, 'ADOPT_AFTER_CLEANUP')
    if (decideError) throw decideError

    // Now wake s1b AFTER `wtOrigin` (and its `.git/worktrees/<id>`) was deleted by `cleanup_worktrees` and `originBranch` was adopted by `s3`:
    // Durable `<commonDir>/viva-branch-owners/` MUST prevent `s1b` from restoring `wtOrigin`!
    await agent.promptTask(s1b.taskId, 'ZOMBIE_AFTER_CLEANUP')
    if (decideError) throw decideError
    assert.equal(fs.existsSync(wtOrigin), false, 'superseded session s1b did not restore old checkout after cleanup')
    await agent.closeTask(s1b.taskId)

    // While s3 is actively running on `driftedBranch`, even an authorized session s4 trying to adopt `driftedBranch` -> rejected due to busy contention!
    const s4 = await agent.startTask({
      adoptWorktrees: { previousSessionId: s3.taskId, branches: [driftedBranch] },
    })
    assert.ok(s4.ok && s4.taskId)
    const holding = agent.promptTask(s3.taskId, 'HOLD_BUSY_BRANCH')
    await holdingEntered
    await agent.promptTask(s4.taskId, 'CONTEND_BUSY_BRANCH')
    releaseHold()
    await holding
    if (decideError) throw decideError
    assert.equal(contendResult?.isError, true, `busy contention must fail, got: ${JSON.stringify(contendResult)}`)
    assert.match(contendResult?.text ?? '', /正由另一运行中会话占用/)
  },
)
