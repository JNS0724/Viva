import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { allocateWorktreeNames } from './name.ts'
import { isPathWithin, normalizePathKey, parseManagedWorktreeRoot, samePath } from './paths.ts'
import {
  allocatePoolCheckoutDir,
  DEFAULT_PROCESS_LIMITS,
  gitArgv,
  POPULATING_MARKER_FILE,
  READY_MARKER_FILE,
  removeStubCheckoutDir,
  runConfinedCommand,
  scanConfinedCommand,
  writeConfinedCheckoutMarker,
  type ProcessLimits,
} from './process.ts'
import type { VivaWorktreeProjectionState } from './projection.ts'
import {
  BRANCH_PREFIX,
  CREATED_RECORD,
  WORKTREE_POOL_DIR,
  type CleanedWorktreeEntry,
  type CleanupWorktreesResult,
  type PrepareWorktreeResult,
  type SkippedWorktreeEntry,
  type WorktreeRecord,
} from './types.ts'

const SKIP_SCAN_DIRS = new Set(['.git', '.agents', 'node_modules', 'dist', 'out', 'build', 'target', 'vendor', '.next', '.turbo'])
const MAX_REPO_SCAN_DEPTH = 3
const MAX_SCANNED_REPOS = 128

interface RegisteredWorktreeEntry {
  readonly path: string
  readonly fields: readonly string[]
}

type CheckoutDiskState = 'healthy' | 'missing' | 'empty-dir' | 'unpopulated' | 'foreign'

export class WorktreeManager {
  private readonly ctx: Context
  private readonly projection: ProjectionHandle<VivaWorktreeProjectionState>
  private readonly limits: ProcessLimits
  private readonly repoLocks = new Map<string, Promise<void>>()
  private readonly pinnedSessions = new Map<Session, number>()
  /** Records whose branch was deleted or whose checkout path is occupied by foreign/irrecoverable content; excluded from reuse & write grant. */
  private readonly retiredRecords = new WeakMap<Session, Set<string>>()

  constructor(
    ctx: Context,
    projection: ProjectionHandle<VivaWorktreeProjectionState>,
    limits: ProcessLimits = DEFAULT_PROCESS_LIMITS,
  ) {
    this.ctx = ctx
    this.projection = projection
    this.limits = limits
  }

  /** Pin `session` across pre-step restoration so concurrent `cleanup_worktrees` sees it as active. */
  async withPinnedSession<T>(session: Session, fn: () => Promise<T>): Promise<T> {
    this.pinnedSessions.set(session, (this.pinnedSessions.get(session) ?? 0) + 1)
    try {
      return await fn()
    } finally {
      const next = (this.pinnedSessions.get(session) ?? 1) - 1
      if (next <= 0) this.pinnedSessions.delete(session)
      else this.pinnedSessions.set(session, next)
    }
  }

  /** Return active (non-retired) worktrees owned by `session`. */
  ownedOf(session: Session): readonly WorktreeRecord[] {
    const retired = this.retiredRecords.get(session)
    const all = this.projection.stateOf(session).created
    if (!retired || retired.size === 0) return all
    return all.filter(item => !retired.has(normalizePathKey(item.worktreePath)))
  }

  private markRetired(session: Session, worktreePath: string): void {
    let set = this.retiredRecords.get(session)
    if (!set) {
      set = new Set()
      this.retiredRecords.set(session, set)
    }
    set.add(normalizePathKey(worktreePath))
  }

  private exclusiveRepo<T>(commonDir: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizePathKey(commonDir)
    const run = (this.repoLocks.get(key) ?? Promise.resolve()).then(fn)
    const tail = run.then(() => {}, () => {})
    this.repoLocks.set(key, tail)
    void tail.then(() => {
      if (this.repoLocks.get(key) === tail) this.repoLocks.delete(key)
    })
    return run
  }

  /**
   * Ensure all surviving session-owned worktrees exist and completed checkout before a turn step runs.
   * Serialized per `commonDir`; never deletes non-empty directories or user re-checkouts.
   */
  async ensureRestored(agent: Agent, signal: AbortSignal): Promise<void> {
    const records = this.ownedOf(agent.session)
    if (records.length === 0) return
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.mode === 'read-only') return

    for (const record of records) {
      await this.exclusiveRepo(record.commonDir, async () => {
        const state = await this.inspectCheckoutState(record, signal)
        if (state === 'healthy') return
        if (state === 'foreign') {
          this.markRetired(agent.session, record.worktreePath)
          return
        }
        const rootInfo = await this.ctx.fs.lstat(record.repositoryRoot, undefined, signal)
        if (rootInfo?.type !== 'directory') {
          this.markRetired(agent.session, record.worktreePath)
          return
        }
        const restored = await this.tryRestoreBranchCheckout(policy, record, state, signal)
        if (!restored) this.markRetired(agent.session, record.worktreePath)
      })
    }
  }

  /** Allocate or reuse an isolated worktree inside `<repositoryRoot>/.agents/worktrees/<dirName>` without changing session cwd. */
  async prepareWorktree(
    agent: Agent,
    request: { repo?: string; name?: string; from?: string },
    signal: AbortSignal,
  ): Promise<PrepareWorktreeResult> {
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.mode === 'read-only') {
      throw new Error('当前处于「仅可查看（read-only）」权限模式，无法创建或恢复 Git 工作树。')
    }

    const sessionCwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const workspaceRoot = this.ctx.fs.processPath(await this.ctx.fs.resolve(policy.workspaceRoot, { signal }))
    const requestedRepo = request.repo?.trim() || '.'
    const repoTarget = await this.ctx.fs.resolve(requestedRepo, { cwd: sessionCwd, signal })
    const repoCandidate = this.ctx.fs.processPath(repoTarget)
    if (!isPathWithin(workspaceRoot, repoCandidate)) {
      throw new Error(`目标仓库路径必须位于当前工作区（${workspaceRoot}）内：${repoCandidate}`)
    }
    const candidateStat = await this.ctx.fs.stat(repoTarget, signal)
    if (candidateStat?.type !== 'directory') {
      throw new Error(`目标仓库目录不存在：${repoCandidate}`)
    }

    const { repositoryRoot, commonDir } = await this.resolveRepositoryIdentity(policy, repoCandidate, workspaceRoot, signal)
    const managedParent = parseManagedWorktreeRoot(repositoryRoot)
    if (managedParent !== null) {
      throw new Error(`目标路径已经是某个托管工作树（${repositoryRoot}），请传入原仓库路径：${managedParent.sourceRepo}`)
    }

    return await this.exclusiveRepo(commonDir, async () => {
      const existing = this.ownedOf(agent.session).find(item => samePath(item.repositoryRoot, repositoryRoot))
      if (existing) {
        const state = await this.inspectCheckoutState(existing, signal)
        if (state === 'healthy') {
          const entries = await this.listWorktrees(policy, repositoryRoot, signal)
          const matched = await this.findMatchingEntry(repositoryRoot, existing.worktreePath, entries, signal)
          if (matched && matched.fields.includes(`branch refs/heads/${existing.branch}`)) {
            return {
              worktreePath: existing.worktreePath,
              branch: existing.branch,
              baseCommit: existing.baseCommit,
              repositoryRoot: existing.repositoryRoot,
              reused: true,
            }
          }
        } else if (state === 'missing' || state === 'empty-dir' || state === 'unpopulated') {
          const restored = await this.tryRestoreBranchCheckout(policy, existing, state, signal)
          if (restored) {
            return {
              worktreePath: existing.worktreePath,
              branch: existing.branch,
              baseCommit: existing.baseCommit,
              repositoryRoot: existing.repositoryRoot,
              reused: true,
            }
          }
        }
        this.markRetired(agent.session, existing.worktreePath)
      }

      const poolPath = await this.verifyPhysicalPool(policy, repositoryRoot, signal, { requireUntracked: true, strictOnInvalid: true })
      if (!poolPath) {
        throw new Error(`无法验证工作树池路径：${path.join(repositoryRoot, WORKTREE_POOL_DIR)}`)
      }

      const revision = request.from?.trim() || 'HEAD'
      const baseOut = await this.git(
        policy,
        repositoryRoot,
        ['--no-optional-locks', 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
        signal,
      )
      const baseCommit = baseOut.stdout.trim()

      const { directoryName, branch } = await this.pickUnusedNames(policy, repositoryRoot, poolPath, String(agent.session.id), request.name, signal)
      const destination = path.join(poolPath, directoryName)

      let resetStarted = false
      try {
        await allocatePoolCheckoutDir(this.ctx, this.limits, policy, repositoryRoot, poolPath, destination, signal)
        await this.git(
          policy,
          repositoryRoot,
          ['--work-tree', repositoryRoot, 'worktree', 'add', '--no-checkout', '-b', branch, '--', destination, baseCommit],
          signal,
        )
        const canonicalWorktree = this.ctx.fs.processPath(await this.ctx.fs.resolve(destination, { signal }))
        await writeConfinedCheckoutMarker(this.ctx, this.limits, policy, repositoryRoot, canonicalWorktree, commonDir, 'populating', signal)
        const overrides = await this.filterOverrides(policy, canonicalWorktree, signal)
        resetStarted = true
        await this.git(
          policy,
          canonicalWorktree,
          ['--work-tree', canonicalWorktree, 'reset', '--hard', '--no-recurse-submodules', baseCommit],
          signal,
          [0],
          overrides,
        )
        await writeConfinedCheckoutMarker(this.ctx, this.limits, policy, repositoryRoot, canonicalWorktree, commonDir, 'ready', signal)
        const record: WorktreeRecord = {
          repositoryRoot,
          commonDir,
          worktreePath: canonicalWorktree,
          branch,
          baseCommit,
        }
        appendPluginRecord(agent.session, CREATED_RECORD, record)
        return {
          worktreePath: canonicalWorktree,
          branch,
          baseCommit,
          repositoryRoot,
          reused: false,
        }
      } catch (err) {
        await this.rollbackFreshWorktree(policy, repositoryRoot, destination, branch, baseCommit, { resetStarted })
        throw err
      }
    })
  }

  /**
   * Manually clean up idle, clean `viva/*` worktrees under `repo` (or across repositories in the workspace).
   * Retains all Git branches, active session/job worktrees, locked worktrees, checkouts with submodules, and checkouts with uncommitted/untracked/ignored files.
   */
  async cleanupWorktrees(
    agent: Agent,
    request: { repo?: string; dryRun?: boolean },
    signal: AbortSignal,
  ): Promise<CleanupWorktreesResult> {
    const dryRun = request.dryRun === true
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (!dryRun && policy.mode === 'read-only') {
      throw new Error('当前处于「仅可查看（read-only）」权限模式，无法删除工作树目录；可传入 dryRun: true 仅预览可清理项。')
    }

    const sessionCwd = await this.ctx.workingDirectory.ensure(agent, signal)
    const workspaceRoot = this.ctx.fs.processPath(await this.ctx.fs.resolve(policy.workspaceRoot, { signal }))
    const explicitRepo = Boolean(request.repo && request.repo.trim().length > 0)

    const candidateRepos: Array<{ repositoryRoot: string; commonDir: string }> = []
    if (explicitRepo) {
      const target = await this.ctx.fs.resolve(request.repo!.trim(), { cwd: sessionCwd, signal })
      const resolved = this.ctx.fs.processPath(target)
      if (!isPathWithin(workspaceRoot, resolved)) {
        throw new Error(`目标路径必须位于当前工作区（${workspaceRoot}）内：${resolved}`)
      }
      candidateRepos.push(await this.resolveRepositoryIdentity(policy, resolved, workspaceRoot, signal))
    } else {
      const discovered = await this.discoverReposWithWorktreePools(workspaceRoot, signal)
      for (const session of this.ctx.sessions.list()) {
        for (const record of this.projection.stateOf(session).created) {
          if (isPathWithin(workspaceRoot, record.repositoryRoot)) discovered.push(record.repositoryRoot)
        }
      }
      const uniqueDirs = new Set<string>()
      for (const dir of discovered) {
        let canonicalDir = dir
        try {
          canonicalDir = this.ctx.fs.processPath(await this.ctx.fs.resolve(dir, { signal }))
        } catch {
          continue
        }
        const key = normalizePathKey(canonicalDir)
        if (uniqueDirs.has(key)) continue
        uniqueDirs.add(key)
        if (candidateRepos.length >= MAX_SCANNED_REPOS) break
        try {
          candidateRepos.push(await this.resolveRepositoryIdentity(policy, canonicalDir, workspaceRoot, signal))
        } catch {
          // Skip folders that are gone or have malformed .git markers.
        }
      }
    }

    const seenRepos = new Set<string>()
    const removed: CleanedWorktreeEntry[] = []
    const skipped: SkippedWorktreeEntry[] = []
    const relDisplay = (p: string) => path.relative(workspaceRoot, p).split(path.sep).join('/') || '.'

    for (const { repositoryRoot, commonDir } of candidateRepos) {
      const repoKey = normalizePathKey(repositoryRoot)
      if (seenRepos.has(repoKey)) continue
      seenRepos.add(repoKey)

      await this.exclusiveRepo(commonDir, async () => {
        const poolPath = await this.verifyPhysicalPool(policy, repositoryRoot, signal, {
          requireUntracked: false,
          strictOnInvalid: explicitRepo,
        })
        if (!poolPath) return

        // Recompute busy occupancy inside the per-repo lock so newly created/resumed/pinned worktrees cannot race.
        const busyWorktrees = this.collectBusyWorktreeKeys(agent)
        const entries = await this.listWorktrees(policy, repositoryRoot, signal)

        for (const entry of entries) {
          const branchField = entry.fields.find(field => field.startsWith('branch refs/heads/'))
          const branch = branchField?.slice('branch refs/heads/'.length) ?? ''
          if (!branch.startsWith(BRANCH_PREFIX)) continue

          const rawCandidate = path.isAbsolute(entry.path) ? path.normalize(entry.path) : path.resolve(repositoryRoot, entry.path)
          if (samePath(rawCandidate, poolPath) || !isPathWithin(poolPath, rawCandidate)) continue
          if (!samePath(path.dirname(rawCandidate), poolPath)) continue

          const entryStat = await this.ctx.fs.lstat(rawCandidate, undefined, signal)
          if (entryStat === undefined) continue

          const entryTarget = await this.ctx.fs.resolve(rawCandidate, { signal })
          const entryPath = this.ctx.fs.processPath(entryTarget)
          const summary: CleanedWorktreeEntry = {
            repo: relDisplay(repositoryRoot),
            worktree: relDisplay(rawCandidate),
            branch,
          }

          if (entryStat.type !== 'directory' || !samePath(path.dirname(entryPath), poolPath)) {
            skipped.push({ ...summary, reason: 'error' })
            continue
          }
          if (entry.fields.some(field => field === 'locked' || field.startsWith('locked '))) {
            skipped.push({ ...summary, reason: 'locked' })
            continue
          }
          if (busyWorktrees.has(normalizePathKey(entryPath)) || busyWorktrees.has(normalizePathKey(rawCandidate))) {
            skipped.push({ ...summary, reason: 'active' })
            continue
          }

          const check = await this.inspectCleanliness(policy, entryPath, branch, signal)
          if (check.state !== 'clean') {
            skipped.push({ ...summary, reason: check.state })
            continue
          }

          if (!dryRun) {
            try {
              await this.git(policy, repositoryRoot, ['worktree', 'remove', '--', entryPath], signal, [0], check.overrides)
            } catch {
              skipped.push({ ...summary, reason: 'error' })
              continue
            }
          }
          removed.push(summary)
        }
      })
    }

    return { dryRun, removed, skipped }
  }

  /** Collect worktrees currently in use by any pinned turn, non-idle agent, live background job, or background caller. */
  private collectBusyWorktreeKeys(caller: Agent): Set<string> {
    const busy = new Set<string>()
    const callerHasPrepare = this.ctx.tools.get('prepare_worktree', caller) !== undefined
    if (callerHasPrepare) {
      for (const item of this.ownedOf(caller.session)) busy.add(normalizePathKey(item.worktreePath))
    }
    const jobs = this.ctx.get('jobs')
    for (const session of this.ctx.sessions.list()) {
      const pinned = (this.pinnedSessions.get(session) ?? 0) > 0
      const liveAgent = this.ctx.agents.get(session.id)
      const agentBusy = liveAgent !== undefined && liveAgent.status !== 'idle'
      const jobBusy = jobs?.list(session.id).some(job => job.status === 'running' || job.status === 'stopping') === true
      if (pinned || agentBusy || jobBusy) {
        for (const item of this.ownedOf(session)) busy.add(normalizePathKey(item.worktreePath))
      }
    }
    return busy
  }

  private async discoverReposWithWorktreePools(workspaceRoot: string, signal: AbortSignal): Promise<string[]> {
    const found: string[] = []
    const walk = async (dir: string, depth: number): Promise<void> => {
      signal.throwIfAborted()
      if (found.length >= MAX_SCANNED_REPOS) return
      const agentsDir = path.join(dir, '.agents')
      const poolDir = path.join(agentsDir, 'worktrees')
      try {
        const [gitStat, agentsStat, poolStat] = await Promise.all([
          fs.lstat(path.join(dir, '.git')).catch(() => null),
          fs.lstat(agentsDir).catch(() => null),
          fs.lstat(poolDir).catch(() => null),
        ])
        if (gitStat && agentsStat?.isDirectory() && poolStat?.isDirectory()) found.push(dir)
      } catch {
        // Ignore unreadable directories.
      }
      if (depth >= MAX_REPO_SCAN_DEPTH || found.length >= MAX_SCANNED_REPOS) return
      let entries
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (found.length >= MAX_SCANNED_REPOS) break
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name)) continue
        await walk(path.join(dir, entry.name), depth + 1)
      }
    }
    await walk(workspaceRoot, 0)
    return found
  }

  private async inspectCleanliness(
    policy: SandboxExecutionPolicy,
    worktreePath: string,
    expectedBranch: string,
    signal: AbortSignal,
  ): Promise<{ state: 'clean'; overrides: NodeJS.ProcessEnv } | { state: 'dirty' | 'error' }> {
    try {
      const overrides = await this.filterOverrides(policy, worktreePath, signal)
      const head = await this.git(
        policy,
        worktreePath,
        ['--no-optional-locks', 'symbolic-ref', 'HEAD'],
        signal,
        [0, 1],
        overrides,
      )
      if (head.exitCode !== 0 || head.stdout.trim() !== `refs/heads/${expectedBranch}`) return { state: 'dirty' }

      // Check submodule administrative directory and `160000` index gitlinks BEFORE `git status`
      // so uninitialized submodule local files are never deleted and initialized submodule filters are never invoked.
      const modulesOut = await this.git(
        policy,
        worktreePath,
        ['--no-optional-locks', 'rev-parse', '--git-path', 'modules'],
        signal,
        [0],
        overrides,
      )
      const modulesTarget = await this.ctx.fs.resolve(modulesOut.stdout.replace(/\r?\n$/, ''), { cwd: worktreePath, signal })
      if ((await this.ctx.fs.lstat(this.ctx.fs.processPath(modulesTarget), undefined, signal)) !== undefined) {
        return { state: 'dirty' }
      }

      const hasGitlink = await scanConfinedCommand(
        this.ctx,
        this.limits,
        policy,
        worktreePath,
        gitArgv(['--no-optional-locks', 'ls-files', '--stage', '-z']),
        signal,
        field => !field.startsWith('160000 '),
        overrides,
      )
      if (hasGitlink) return { state: 'dirty' }

      // Any staged, unstaged, untracked, or gitignored file retains the directory so unversioned files are never lost.
      const dirty = await scanConfinedCommand(
        this.ctx,
        this.limits,
        policy,
        worktreePath,
        gitArgv(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none']),
        signal,
        () => false,
        overrides,
      )
      if (dirty) return { state: 'dirty' }

      // Any assume-unchanged (lowercase status) or skip-worktree ('S'/'s') index flag retains the directory.
      const hiddenModified = await scanConfinedCommand(
        this.ctx,
        this.limits,
        policy,
        worktreePath,
        gitArgv(['--no-optional-locks', 'ls-files', '-v', '-z']),
        signal,
        field => !(field.length > 0 && (/^[a-z]/.test(field) || field.startsWith('S '))),
        overrides,
      )
      if (hiddenModified) return { state: 'dirty' }

      return { state: 'clean', overrides }
    } catch {
      return { state: 'error' }
    }
  }

  private async inspectCheckoutState(record: WorktreeRecord, signal: AbortSignal): Promise<CheckoutDiskState> {
    const dirStat = await this.ctx.fs.lstat(record.worktreePath, undefined, signal)
    if (dirStat === undefined) return 'missing'
    if (dirStat.type !== 'directory') return 'foreign'

    const dotGitPath = path.join(record.worktreePath, '.git')
    const dotGitStat = await this.ctx.fs.lstat(dotGitPath, undefined, signal)
    if (dotGitStat === undefined) {
      const children = await fs.readdir(record.worktreePath).catch(() => null)
      return children !== null && children.length === 0 ? 'empty-dir' : 'foreign'
    }
    if (dotGitStat.type !== 'file') return 'foreign'

    try {
      const worktreesPool = path.join(record.commonDir, 'worktrees')
      const poolStat = await this.ctx.fs.lstat(worktreesPool, undefined, signal)
      if (poolStat?.type !== 'directory') return 'foreign'

      const rawPointer = await fs.readFile(dotGitPath, 'utf8')
      const match = /^gitdir:\s*(.+)\r?$/m.exec(rawPointer)
      if (!match?.[1]) return 'foreign'
      const gitDir = path.resolve(record.worktreePath, match[1].trim())
      const gitDirStat = await this.ctx.fs.lstat(gitDir, undefined, signal)
      if (gitDirStat?.type !== 'directory') return 'foreign'

      const [realParent, realPool, realDotGit] = await Promise.all([
        fs.realpath(path.dirname(gitDir)),
        fs.realpath(worktreesPool),
        fs.realpath(dotGitPath),
      ])
      if (!samePath(realParent, realPool)) return 'foreign'

      const backRaw = await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')
      const realBack = await fs.realpath(path.resolve(gitDir, backRaw.trim()))
      if (!samePath(realBack, realDotGit)) return 'foreign'

      const headRaw = await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')
      if (headRaw.trim() !== `ref: refs/heads/${record.branch}`) return 'foreign'

      const [readyStat, populatingStat] = await Promise.all([
        this.ctx.fs.lstat(path.join(gitDir, READY_MARKER_FILE), undefined, signal),
        this.ctx.fs.lstat(path.join(gitDir, POPULATING_MARKER_FILE), undefined, signal),
      ])
      if (populatingStat !== undefined) {
        const children = await fs.readdir(record.worktreePath).catch(() => null)
        return children !== null && children.length === 1 && children[0] === '.git' ? 'unpopulated' : 'foreign'
      }
      if (readyStat?.type === 'file') return 'healthy'

      // Neither `viva-populating` nor `viva-ready` is present: if a user manually re-checked-out `record.branch`
      // at `record.worktreePath`, preserve their checkout and files untouched as healthy!
      const indexStat = await this.ctx.fs.lstat(path.join(gitDir, 'index'), undefined, signal)
      if (indexStat?.type === 'file') return 'healthy'
      const children = await fs.readdir(record.worktreePath).catch(() => null)
      return children !== null && children.length === 1 && children[0] === '.git' ? 'unpopulated' : 'healthy'
    } catch {
      return 'foreign'
    }
  }

  private async rollbackFreshWorktree(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    destination: string,
    branch: string,
    baseCommit: string,
    state: { resetStarted: boolean },
  ): Promise<void> {
    const cleanupSignal = new AbortController().signal
    try {
      if (!state.resetStarted) {
        await removeStubCheckoutDir(this.ctx, this.limits, policy, repositoryRoot, destination, true, cleanupSignal).catch(() => {})
      }
      const destStat = await this.ctx.fs.lstat(destination, undefined, cleanupSignal)
      let removedCheckout = destStat === undefined
      if (destStat === undefined) {
        const entries = await this.listWorktrees(policy, repositoryRoot, cleanupSignal).catch(() => [] as RegisteredWorktreeEntry[])
        const matched = await this.findMatchingEntry(repositoryRoot, destination, entries, cleanupSignal)
        if (matched && !matched.fields.some(f => f === 'locked' || f.startsWith('locked '))) {
          await this.git(policy, repositoryRoot, ['worktree', 'remove', '--', destination], cleanupSignal, [0, 128]).catch(() => {})
        }
      } else if (destStat.type === 'directory') {
        // Post-reset cancellation: remove only if the freshly populated checkout is completely clean (never `--force`).
        const check = await this.inspectCleanliness(policy, destination, branch, cleanupSignal)
        if (check.state === 'clean') {
          await this.git(policy, repositoryRoot, ['worktree', 'remove', '--', destination], cleanupSignal, [0], check.overrides)
            .then(() => { removedCheckout = true })
            .catch(() => {})
        }
      }

      if (removedCheckout) {
        const tip = await this.git(
          policy,
          repositoryRoot,
          ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
          cleanupSignal,
          [0, 1],
        ).catch(() => ({ stdout: '', exitCode: 1 }))
        if (tip.exitCode === 0 && tip.stdout.trim() === baseCommit) {
          await this.git(policy, repositoryRoot, ['branch', '-D', '--', branch], cleanupSignal, [0, 1]).catch(() => {})
        }
      }
    } catch {
      // Best-effort non-destructive rollback.
    }
  }

  private async tryRestoreBranchCheckout(
    policy: SandboxExecutionPolicy,
    record: WorktreeRecord,
    diskState: 'missing' | 'empty-dir' | 'unpopulated',
    signal: AbortSignal,
  ): Promise<boolean> {
    const branchExists = await this.git(
      policy,
      record.repositoryRoot,
      ['--no-optional-locks', 'show-ref', '--verify', '--quiet', `refs/heads/${record.branch}`],
      signal,
      [0, 1],
    )
    if (branchExists.exitCode !== 0) return false

    const poolPath = await this.verifyPhysicalPool(policy, record.repositoryRoot, signal, {
      requireUntracked: true,
      strictOnInvalid: false,
    })
    if (!poolPath) return false
    if (!isPathWithin(poolPath, record.worktreePath) || samePath(poolPath, record.worktreePath) || !samePath(path.dirname(record.worktreePath), poolPath)) {
      return false
    }

    if (diskState === 'unpopulated') {
      const overrides = await this.filterOverrides(policy, record.worktreePath, signal)
      await this.git(
        policy,
        record.worktreePath,
        ['--work-tree', record.worktreePath, 'reset', '--hard', '--no-recurse-submodules', 'HEAD'],
        signal,
        [0],
        overrides,
      )
      await writeConfinedCheckoutMarker(this.ctx, this.limits, policy, record.repositoryRoot, record.worktreePath, record.commonDir, 'ready', signal)
      return true
    }

    if (diskState === 'empty-dir') {
      await removeStubCheckoutDir(this.ctx, this.limits, policy, record.repositoryRoot, record.worktreePath, false, signal).catch(() => {})
    }
    if ((await this.ctx.fs.lstat(record.worktreePath, undefined, signal)) !== undefined) {
      return false
    }

    const entries = await this.listWorktrees(policy, record.repositoryRoot, signal)
    const stale = await this.findMatchingEntry(record.repositoryRoot, record.worktreePath, entries, signal)
    if (stale) {
      if (stale.fields.some(field => field === 'locked' || field.startsWith('locked '))) return false
      await this.git(policy, record.repositoryRoot, ['worktree', 'remove', '--', record.worktreePath], signal, [0, 128]).catch(() => {})
    }

    let resetStarted = false
    try {
      await allocatePoolCheckoutDir(this.ctx, this.limits, policy, record.repositoryRoot, poolPath, record.worktreePath, signal)
      await this.git(
        policy,
        record.repositoryRoot,
        ['--work-tree', record.repositoryRoot, 'worktree', 'add', '--no-checkout', '--', record.worktreePath, record.branch],
        signal,
      )
      await writeConfinedCheckoutMarker(this.ctx, this.limits, policy, record.repositoryRoot, record.worktreePath, record.commonDir, 'populating', signal)
      const overrides = await this.filterOverrides(policy, record.worktreePath, signal)
      resetStarted = true
      await this.git(
        policy,
        record.worktreePath,
        ['--work-tree', record.worktreePath, 'reset', '--hard', '--no-recurse-submodules', 'HEAD'],
        signal,
        [0],
        overrides,
      )
      await writeConfinedCheckoutMarker(this.ctx, this.limits, policy, record.repositoryRoot, record.worktreePath, record.commonDir, 'ready', signal)
      return true
    } catch (err) {
      if (!resetStarted) {
        const cleanupSignal = new AbortController().signal
        await removeStubCheckoutDir(this.ctx, this.limits, policy, record.repositoryRoot, record.worktreePath, true, cleanupSignal).catch(() => {})
        if ((await this.ctx.fs.lstat(record.worktreePath, undefined, cleanupSignal)) === undefined) {
          await this.git(policy, record.repositoryRoot, ['worktree', 'remove', '--', record.worktreePath], cleanupSignal, [0, 128]).catch(() => {})
        }
      }
      throw err
    }
  }

  private async resolveRepositoryIdentity(
    policy: SandboxExecutionPolicy,
    dir: string,
    workspaceRoot: string,
    signal: AbortSignal,
  ): Promise<{ repositoryRoot: string; commonDir: string }> {
    const topOut = await this.git(policy, dir, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], signal)
    const rootTarget = await this.ctx.fs.resolve(topOut.stdout.replace(/\r?\n$/, ''), { cwd: dir, signal })
    const repositoryRoot = this.ctx.fs.processPath(rootTarget)
    if (!isPathWithin(workspaceRoot, repositoryRoot)) {
      throw new Error(`Git 仓库根目录（${repositoryRoot}）位于当前会话工作区（${workspaceRoot}）之外，无法在其内部创建隔离工作树。`)
    }
    const commonOut = await this.git(policy, repositoryRoot, ['--no-optional-locks', 'rev-parse', '--git-common-dir'], signal)
    const commonTarget = await this.ctx.fs.resolve(commonOut.stdout.replace(/\r?\n$/, ''), { cwd: repositoryRoot, signal })
    const commonDir = this.ctx.fs.processPath(commonTarget)
    return { repositoryRoot, commonDir }
  }

  /**
   * Verify `<repositoryRoot>/.agents` and `<repositoryRoot>/.agents/worktrees` segment-by-segment without following symlinks.
   * Rejects symlinks, junctions, files, and Git-tracked pool paths.
   */
  private async verifyPhysicalPool(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    signal: AbortSignal,
    options: { requireUntracked: boolean; strictOnInvalid: boolean },
  ): Promise<string | null> {
    const agentsDir = path.join(repositoryRoot, '.agents')
    const agentsStat = await this.ctx.fs.lstat(agentsDir, undefined, signal)
    if (agentsStat !== undefined && agentsStat.type !== 'directory') {
      if (options.strictOnInvalid) {
        throw new Error(`仓库下的 .agents 不是普通目录（不能是文件或软链接）：${agentsDir}`)
      }
      return null
    }
    if (agentsStat === undefined && !options.requireUntracked) return null

    const lexicalPoolDir = path.join(agentsDir, 'worktrees')
    const poolStat = await this.ctx.fs.lstat(lexicalPoolDir, undefined, signal)
    if (poolStat !== undefined && poolStat.type !== 'directory') {
      if (options.strictOnInvalid) {
        throw new Error(`仓库下的 ${WORKTREE_POOL_DIR} 不是普通目录（不能是文件或软链接）：${lexicalPoolDir}`)
      }
      return null
    }
    if (poolStat === undefined && !options.requireUntracked) return null

    const poolTarget = await this.ctx.fs.resolve(WORKTREE_POOL_DIR, { cwd: repositoryRoot, signal })
    const poolPath = this.ctx.fs.processPath(poolTarget)
    if (
      !isPathWithin(repositoryRoot, poolPath)
      || samePath(repositoryRoot, poolPath)
      || !samePath(path.dirname(poolPath), agentsDir)
      || !samePath(path.dirname(path.dirname(poolPath)), repositoryRoot)
    ) {
      if (options.strictOnInvalid) {
        throw new Error(`工作树池路径异常（包含软链接重定向或越界）：${poolPath}`)
      }
      return null
    }

    if (options.requireUntracked) {
      const tracked = await this.git(policy, repositoryRoot, ['--no-optional-locks', 'ls-files', '--', WORKTREE_POOL_DIR], signal)
      if (tracked.stdout.trim().length > 0) {
        throw new Error(`仓库下的 ${WORKTREE_POOL_DIR} 已被 Git 跟踪，拒绝作为临时工作树目录使用。`)
      }
    }
    return poolPath
  }

  private async pickUnusedNames(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    poolPath: string,
    sessionId: string,
    requestedName: string | undefined,
    signal: AbortSignal,
  ): Promise<{ directoryName: string; branch: string }> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = allocateWorktreeNames(sessionId, requestedName)
      await this.git(policy, repositoryRoot, ['check-ref-format', `refs/heads/${candidate.branch}`], signal)
      const refCheck = await this.git(
        policy,
        repositoryRoot,
        ['--no-optional-locks', 'show-ref', '--verify', '--quiet', `refs/heads/${candidate.branch}`],
        signal,
        [0, 1],
      )
      if (refCheck.exitCode === 0) continue
      const destPath = path.join(poolPath, candidate.directoryName)
      if ((await this.ctx.fs.lstat(destPath, undefined, signal)) !== undefined) continue
      return candidate
    }
    throw new Error('无法分配不冲突的工作树分支名称，请稍后重试。')
  }

  private async listWorktrees(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    signal: AbortSignal,
  ): Promise<RegisteredWorktreeEntry[]> {
    const entries: Array<{ path: string; fields: string[] }> = []
    let fields: string[] = []
    await scanConfinedCommand(
      this.ctx,
      this.limits,
      policy,
      repositoryRoot,
      gitArgv(['--no-optional-locks', 'worktree', 'list', '--porcelain', '-z']),
      signal,
      (field) => {
        if (field.startsWith('worktree ')) {
          fields = [field]
          entries.push({ path: field.slice('worktree '.length), fields })
        } else if (field.length > 0) {
          fields.push(field)
        }
        return true
      },
    )
    return entries
  }

  private async findMatchingEntry(
    repositoryRoot: string,
    targetPath: string,
    entries: readonly RegisteredWorktreeEntry[],
    signal: AbortSignal,
  ): Promise<RegisteredWorktreeEntry | undefined> {
    for (const entry of entries) {
      try {
        const resolved = this.ctx.fs.processPath(await this.ctx.fs.resolve(entry.path, { cwd: repositoryRoot, signal }))
        if (samePath(resolved, targetPath)) return entry
      } catch {
        // Ignore unresolvable stale worktree paths.
      }
    }
    return undefined
  }

  private async filterOverrides(
    policy: SandboxExecutionPolicy,
    checkoutPath: string,
    signal: AbortSignal,
  ): Promise<NodeJS.ProcessEnv> {
    const configured = await this.git(
      policy,
      checkoutPath,
      ['--no-optional-locks', 'config', '--null', '--name-only', '--get-regexp', '^filter\\.'],
      signal,
      [0, 1],
    )
    const drivers = new Set<string>()
    for (const key of configured.stdout.split('\0')) {
      const separator = key.lastIndexOf('.')
      if (separator > 'filter.'.length && ['clean', 'smudge', 'process', 'required'].includes(key.slice(separator + 1))) {
        drivers.add(key.slice('filter.'.length, separator))
      }
    }
    const overrides: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(drivers.size * 4) }
    let index = 0
    for (const driver of drivers) {
      for (const attribute of ['clean', 'smudge', 'process', 'required']) {
        overrides[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${attribute}`
        overrides[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
        index += 1
      }
    }
    return overrides
  }

  private git(
    policy: SandboxExecutionPolicy,
    cwd: string,
    args: readonly string[],
    signal: AbortSignal,
    allowedExitCodes: readonly number[] = [0],
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ stdout: string; exitCode: number }> {
    return runConfinedCommand(this.ctx, this.limits, policy, cwd, gitArgv(args), signal, allowedExitCodes, env)
  }
}
