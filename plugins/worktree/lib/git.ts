import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { type Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '../../host/lib/service.ts'
import { allocateWorktreeNames } from './name.ts'
import { isPathWithin, normalizePathKey, parseManagedWorktreeRoot, samePath } from './paths.ts'
import {
  DEFAULT_PROCESS_LIMITS,
  ensureConfinedPoolDir,
  gitArgv,
  runConfinedCommand,
  scanConfinedCommand,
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

const OWNER_MARKER_FILE = 'viva-owner'
const BRANCH_OWNERS_DIR = 'viva-branch-owners'

type CheckoutDiskState = 'healthy' | 'missing' | 'foreign' | 'superseded'

type RestoreAttemptOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

export class WorktreeManager {
  private readonly ctx: Context
  private readonly projection: ProjectionHandle<VivaWorktreeProjectionState>
  private readonly limits: ProcessLimits
  private readonly repoLocks = new Map<string, Promise<void>>()
  private readonly pinnedSessions = new Map<Session, number>()
  /** Records whose branch is unavailable or whose checkout path is occupied by foreign content; excluded from reuse & write grant. */
  private readonly retiredRecords = new WeakMap<Session, Set<string>>()
  /** Missing checkouts already reported once while in `read-only` mode so steps do not repeat identical notices. */
  private readonly readOnlyNotifiedRecords = new WeakMap<Session, Set<string>>()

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

  /** Return owned worktrees verified on disk to still be healthy checkouts of their recorded `viva/*` branch. */
  async writableOwnedOf(
    agent: Agent,
    policy: SandboxExecutionPolicy,
    signal: AbortSignal,
  ): Promise<readonly WorktreeRecord[]> {
    const candidates = this.ownedOf(agent.session)
    if (candidates.length === 0) return candidates
    const sessionId = String(agent.session.id)
    const verified: WorktreeRecord[] = []
    for (const record of candidates) {
      const state = await this.inspectCheckoutState(policy, record, signal, sessionId)
      if (state === 'healthy') {
        verified.push(record)
      } else if (state === 'foreign' || state === 'superseded') {
        this.markRetired(agent.session, record.worktreePath)
      }
    }
    return verified
  }

  private markRetired(session: Session, worktreePath: string): void {
    let set = this.retiredRecords.get(session)
    if (!set) {
      set = new Set()
      this.retiredRecords.set(session, set)
    }
    set.add(normalizePathKey(worktreePath))
  }

  /** Record that a missing checkout was reported in `read-only` mode; returns `true` if already reported. */
  private markReadOnlyNotified(session: Session, worktreePath: string): boolean {
    let set = this.readOnlyNotifiedRecords.get(session)
    if (!set) {
      set = new Set()
      this.readOnlyNotifiedRecords.set(session, set)
    }
    const key = normalizePathKey(worktreePath)
    if (set.has(key)) return true
    set.add(key)
    return false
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
   * Ensure all surviving session-owned worktrees exist and match their recorded branch before a turn step runs.
   * Never aborts the step on per-repository restoration failure (only rethrows caller abort):
   * foreign or unrecoverable worktrees suspend write authorization and return a diagnostic notice for the agent.
   */
  async ensureRestored(agent: Agent, signal: AbortSignal): Promise<string[]> {
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.mode !== 'read-only') {
      this.readOnlyNotifiedRecords.delete(agent.session)
    }
    const records = this.ownedOf(agent.session)
    if (records.length === 0) return []

    const workspaceRoot = await this.ctx.fs.resolve(policy.workspaceRoot, { signal })
      .then(target => this.ctx.fs.processPath(target))
      .catch(() => policy.workspaceRoot)
    const notices: string[] = []
    const formatNotice = (record: WorktreeRecord, reason: string): string => {
      const relRepo = path.relative(workspaceRoot, record.repositoryRoot).split(path.sep).join('/') || '.'
      if (policy.mode === 'read-only') {
        return `【工作树恢复提示】历史工作树 ${record.worktreePath}（分支 ${record.branch}）未能自动恢复：${reason}。已暂停该旧路径的写权限；当前处于仅可查看（read-only）模式，可直接继续只读查阅，如需修改代码请先切换为可写权限模式。`
      }
      return `【工作树恢复提示】历史工作树 ${record.worktreePath}（分支 ${record.branch}）未能自动恢复：${reason}。已暂停该旧路径的写权限；若仅回答问题或操作其他仓库可直接继续，若需继续修改该仓库请调用 prepare_worktree(${JSON.stringify({ repo: relRepo })}) 分配新的隔离工作树。`
    }

    const sessionId = String(agent.session.id)
    for (const record of records) {
      signal.throwIfAborted()
      try {
        await this.exclusiveRepo(record.commonDir, async () => {
          const state = await this.inspectCheckoutState(policy, record, signal, sessionId)
          if (state === 'healthy') {
            this.readOnlyNotifiedRecords.get(agent.session)?.delete(normalizePathKey(record.worktreePath))
            return
          }
          if (state === 'superseded') {
            this.markRetired(agent.session, record.worktreePath)
            notices.push(formatNotice(record, '原隔离工作树已被后续接管会话复用，当前旧会话已停用对该目录的写权限'))
            return
          }
          if (state === 'foreign') {
            this.markRetired(agent.session, record.worktreePath)
            notices.push(formatNotice(record, '原工作树目录已被外部文件或其他分支检出占用'))
            return
          }
          if (policy.mode === 'read-only') {
            if (!this.markReadOnlyNotified(agent.session, record.worktreePath)) {
              notices.push(formatNotice(record, '当前处于仅可查看（read-only）权限模式，无法自动重建缺失的工作树目录'))
            }
            return
          }
          const rootInfo = await this.ctx.fs.lstat(record.repositoryRoot, undefined, signal)
          if (rootInfo?.type !== 'directory') {
            this.markRetired(agent.session, record.worktreePath)
            notices.push(formatNotice(record, `源仓库目录不存在（${record.repositoryRoot}）`))
            return
          }
          const outcome = await this.tryRestoreBranchCheckout(policy, record, sessionId, signal)
          if (!outcome.ok) {
            this.markRetired(agent.session, record.worktreePath)
            notices.push(formatNotice(record, outcome.reason))
          }
        })
      } catch (err) {
        if (signal.aborted) throw err
        this.markRetired(agent.session, record.worktreePath)
        const detail = err instanceof Error ? err.message : String(err)
        notices.push(formatNotice(record, detail))
      }
    }
    return notices
  }

  /** Allocate or reuse an isolated worktree inside `<repositoryRoot>/.agents/worktrees/<dirName>` without changing session cwd. */
  async prepareWorktree(
    agent: Agent,
    request: { repo?: string; name?: string; from?: string; reuseBranch?: string },
    signal: AbortSignal,
  ): Promise<PrepareWorktreeResult> {
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    if (policy.mode === 'read-only') {
      throw new Error('当前处于「仅可查看（read-only）」权限模式，无法创建或恢复 Git 工作树。')
    }
    this.readOnlyNotifiedRecords.delete(agent.session)

    const workspaceRoot = this.ctx.fs.processPath(await this.ctx.fs.resolve(policy.workspaceRoot, { signal }))
    const requestedRepo = request.repo?.trim() || '.'
    const repoTarget = await this.ctx.fs.resolve(requestedRepo, { cwd: workspaceRoot, signal })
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

    const sessionId = String(agent.session.id)
    const requestedReuseBranch = request.reuseBranch?.trim() || undefined
    if (requestedReuseBranch !== undefined && !requestedReuseBranch.startsWith(BRANCH_PREFIX)) {
      throw new Error(`reuseBranch 仅允许复用受托管的 ${BRANCH_PREFIX}* 隔离分支：${requestedReuseBranch}`)
    }

    return await this.exclusiveRepo(commonDir, async () => {
      const existing = this.ownedOf(agent.session).find(item => samePath(item.repositoryRoot, repositoryRoot))
      if (existing && (!requestedReuseBranch || existing.branch === requestedReuseBranch)) {
        const state = await this.inspectCheckoutState(policy, existing, signal, sessionId)
        if (state === 'healthy') {
          const entries = await this.listWorktrees(policy, repositoryRoot, signal)
          const matched = await this.findMatchingEntry(repositoryRoot, existing.worktreePath, entries, signal)
          if (matched !== undefined) {
            await this.stampOwnership(commonDir, existing.worktreePath, existing.branch, sessionId, signal)
            return {
              worktreePath: existing.worktreePath,
              branch: existing.branch,
              baseCommit: existing.baseCommit,
              repositoryRoot: existing.repositoryRoot,
              reused: true,
            }
          }
        } else if (state === 'foreign' && !requestedReuseBranch) {
          // If the same session switched HEAD to another `viva/*` branch inside its own worktree, update the record in place.
          const driftedBranch = await this.detectSameSessionVivaDrift(policy, existing, sessionId, signal)
          if (driftedBranch) {
            const entries = await this.listWorktrees(policy, repositoryRoot, signal)
            const matched = await this.findMatchingEntry(repositoryRoot, existing.worktreePath, entries, signal)
            if (matched !== undefined) {
              const updatedRecord: WorktreeRecord = { ...existing, branch: driftedBranch }
              appendPluginRecord(agent.session, CREATED_RECORD, updatedRecord)
              await this.stampOwnership(commonDir, existing.worktreePath, driftedBranch, sessionId, signal)
              return {
                worktreePath: updatedRecord.worktreePath,
                branch: updatedRecord.branch,
                baseCommit: updatedRecord.baseCommit,
                repositoryRoot: updatedRecord.repositoryRoot,
                reused: true,
              }
            }
          }
        } else if (state === 'missing') {
          const outcome = await this.tryRestoreBranchCheckout(policy, existing, sessionId, signal)
          if (outcome.ok) {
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
      } else if (existing && requestedReuseBranch && existing.branch !== requestedReuseBranch) {
        this.markRetired(agent.session, existing.worktreePath)
      }

      const poolPath = await this.verifyPhysicalPool(policy, repositoryRoot, signal, { requireUntracked: true, strictOnInvalid: true })
      if (!poolPath) {
        throw new Error(`无法验证工作树池路径：${path.join(repositoryRoot, WORKTREE_POOL_DIR)}`)
      }

      if (requestedReuseBranch) {
        return await this.adoptExistingVivaBranch(agent, policy, repositoryRoot, commonDir, poolPath, requestedReuseBranch, signal)
      }

      const revision = request.from?.trim() || 'HEAD'
      const baseOut = await this.git(
        policy,
        repositoryRoot,
        ['--no-optional-locks', 'rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
        signal,
      )
      const baseCommit = baseOut.stdout.trim()

      const { directoryName, branch } = await this.pickUnusedNames(policy, repositoryRoot, poolPath, sessionId, request.name, signal)
      const destination = path.join(poolPath, directoryName)

      try {
        await ensureConfinedPoolDir(this.ctx, this.limits, policy, repositoryRoot, poolPath, signal)
        const overrides = await this.filterOverrides(policy, repositoryRoot, signal)
        await this.git(
          policy,
          repositoryRoot,
          ['--work-tree', repositoryRoot, 'worktree', 'add', '-b', branch, '--', destination, baseCommit],
          signal,
          [0],
          overrides,
        )
        const canonicalWorktree = this.ctx.fs.processPath(await this.ctx.fs.resolve(destination, { signal }))
        await this.stampOwnership(commonDir, canonicalWorktree, branch, sessionId, signal)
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
        await this.rollbackFreshWorktree(policy, repositoryRoot, destination, branch, baseCommit)
        throw err
      }
    })
  }

  private async adoptExistingVivaBranch(
    agent: Agent,
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    commonDir: string,
    poolPath: string,
    reuseBranch: string,
    signal: AbortSignal,
  ): Promise<PrepareWorktreeResult> {
    const sessionId = String(agent.session.id)
    await this.git(policy, repositoryRoot, ['check-ref-format', `refs/heads/${reuseBranch}`], signal)
    const branchOwner = await this.readBranchOwner(commonDir, reuseBranch)
    const createdBySelf = this.projection.stateOf(agent.session).created.some(
      item => samePath(item.repositoryRoot, repositoryRoot) && item.branch === reuseBranch,
    )
    const sameSessionAuthorized = branchOwner === sessionId || (branchOwner === null && createdBySelf)
    const grant = this.ctx.get('vivaHost')?.getWorktreeAdoptionGrant?.(sessionId) ?? null
    const crossSessionAuthorized = grant !== null
      && grant.branches.includes(reuseBranch)
      && (branchOwner === null || branchOwner === grant.previousSessionId || branchOwner === sessionId)
    if (!sameSessionAuthorized && !crossSessionAuthorized) {
      throw new Error(`当前会话未被宿主授权接管隔离分支 ${reuseBranch}；如需在当前会话隔离修改，请省略 reuseBranch 创建新的工作树分支。`)
    }
    const prevOwnerToFence = branchOwner ?? grant?.previousSessionId ?? null
    if (prevOwnerToFence !== null && prevOwnerToFence !== sessionId && this.isSessionIdBusy(prevOwnerToFence)) {
      throw new Error(`隔离分支 ${reuseBranch} 所在工作树正由另一运行中会话占用，请等待其结束后再复用`)
    }

    const tipOut = await this.git(
      policy,
      repositoryRoot,
      ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `refs/heads/${reuseBranch}^{commit}`],
      signal,
      [0, 1],
    )
    if (tipOut.exitCode !== 0 || !tipOut.stdout.trim()) {
      throw new Error(`待复用的隔离分支不存在：${reuseBranch}`)
    }
    const baseCommit = tipOut.stdout.trim()
    const entries = await this.listWorktrees(policy, repositoryRoot, signal)
    const branchHolder = await this.findBranchHolderEntry(commonDir, repositoryRoot, poolPath, entries, reuseBranch, signal)

    if (branchHolder) {
      if (branchHolder.fields.some(field => field === 'locked' || field.startsWith('locked '))) {
        throw new Error(`待复用的隔离分支 ${reuseBranch} 所在工作树处于 Git 锁定状态，无法接管`)
      }
      const rawHolder = path.isAbsolute(branchHolder.path)
        ? path.normalize(branchHolder.path)
        : path.resolve(repositoryRoot, branchHolder.path)
      if (samePath(rawHolder, poolPath) || !isPathWithin(poolPath, rawHolder) || !samePath(path.dirname(rawHolder), poolPath)) {
        throw new Error(`待复用的隔离分支 ${reuseBranch} 当前检出在受管池目录之外（${rawHolder}），拒绝跨目录接管`)
      }
      const holderStat = await this.ctx.fs.lstat(rawHolder, undefined, signal)
      if (holderStat === undefined) {
        throw new Error(`隔离分支 ${reuseBranch} 的原工作树目录（${rawHolder}）不在原位，但 Git 工作树注册仍保留；为保护未决状态拒绝自动清理，请执行 git worktree repair 或 git worktree prune 后重试`)
      }
      if (holderStat.type !== 'directory') {
        throw new Error(`隔离分支 ${reuseBranch} 原工作树路径不是目录（${rawHolder}），无法原地接管`)
      }
      const holderPath = this.ctx.fs.processPath(await this.ctx.fs.resolve(rawHolder, { signal }))
      const busyWorktrees = this.collectBusyWorktreeKeys(agent, { excludeSelf: true })
      const dirOwner = await this.readWorktreeOwner(commonDir, holderPath, signal)
      if (
        !sameSessionAuthorized
        && dirOwner !== null
        && dirOwner !== sessionId
        && dirOwner !== grant?.previousSessionId
      ) {
        throw new Error(`隔离分支 ${reuseBranch} 所在工作树当前归属另一会话，拒绝跨会话接管`)
      }
      if (
        busyWorktrees.has(normalizePathKey(holderPath))
        || busyWorktrees.has(normalizePathKey(rawHolder))
        || (dirOwner !== null && dirOwner !== sessionId && this.isSessionIdBusy(dirOwner))
      ) {
        throw new Error(`隔离分支 ${reuseBranch} 所在工作树正由另一运行中会话占用，请等待其结束后再复用`)
      }
      const candidateRecord: WorktreeRecord = {
        repositoryRoot,
        commonDir,
        worktreePath: holderPath,
        branch: reuseBranch,
        baseCommit,
      }
      const diskState = await this.inspectCheckoutState(policy, candidateRecord, signal)
      if (diskState !== 'healthy') {
        throw new Error(`隔离分支 ${reuseBranch} 原工作树状态异常（${diskState}），无法原地接管`)
      }
      await this.stampOwnership(commonDir, holderPath, reuseBranch, sessionId, signal)
      for (const oldOwner of new Set([prevOwnerToFence, dirOwner])) {
        if (oldOwner && oldOwner !== sessionId) {
          for (const loaded of this.ctx.sessions.list()) {
            if (String(loaded.id) === oldOwner) {
              this.markRetired(loaded, holderPath)
            }
          }
        }
      }
      appendPluginRecord(agent.session, CREATED_RECORD, candidateRecord)
      return {
        worktreePath: holderPath,
        branch: reuseBranch,
        baseCommit,
        repositoryRoot,
        reused: true,
      }
    }

    const dirHint = reuseBranch.slice(BRANCH_PREFIX.length) || 'reuse'
    const destination = await this.pickUnusedDirectoryOnly(poolPath, sessionId, dirHint, signal)
    await ensureConfinedPoolDir(this.ctx, this.limits, policy, repositoryRoot, poolPath, signal)
    const overrides = await this.filterOverrides(policy, repositoryRoot, signal)
    await this.git(
      policy,
      repositoryRoot,
      ['--work-tree', repositoryRoot, 'worktree', 'add', '--', destination, reuseBranch],
      signal,
      [0],
      overrides,
    )
    const canonicalWorktree = this.ctx.fs.processPath(await this.ctx.fs.resolve(destination, { signal }))
    await this.stampOwnership(commonDir, canonicalWorktree, reuseBranch, sessionId, signal)
    if (prevOwnerToFence && prevOwnerToFence !== sessionId) {
      for (const loaded of this.ctx.sessions.list()) {
        if (String(loaded.id) === prevOwnerToFence) {
          for (const item of this.projection.stateOf(loaded).created) {
            if (samePath(item.repositoryRoot, repositoryRoot) && item.branch === reuseBranch) {
              this.markRetired(loaded, item.worktreePath)
            }
          }
        }
      }
    }
    const record: WorktreeRecord = {
      repositoryRoot,
      commonDir,
      worktreePath: canonicalWorktree,
      branch: reuseBranch,
      baseCommit,
    }
    appendPluginRecord(agent.session, CREATED_RECORD, record)
    return {
      worktreePath: canonicalWorktree,
      branch: reuseBranch,
      baseCommit,
      repositoryRoot,
      reused: true,
    }
  }

  /**
   * Manually clean up idle, clean `viva/*` worktrees under `repo` (or across repositories in the workspace).
   * Retains all Git branches, active session/job worktrees, locked worktrees, submodule checkouts, and checkouts with
   * uncommitted, untracked, or gitignored files.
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

    const workspaceRoot = this.ctx.fs.processPath(await this.ctx.fs.resolve(policy.workspaceRoot, { signal }))
    const explicitRepo = Boolean(request.repo && request.repo.trim().length > 0)

    const candidateRepos: Array<{ repositoryRoot: string; commonDir: string }> = []
    if (explicitRepo) {
      const target = await this.ctx.fs.resolve(request.repo!.trim(), { cwd: workspaceRoot, signal })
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
  private collectBusyWorktreeKeys(caller: Agent, options?: { excludeSelf?: boolean }): Set<string> {
    const busy = new Set<string>()
    const callerHasPrepare = this.ctx.tools.get('prepare_worktree', caller) !== undefined
    if (callerHasPrepare && !options?.excludeSelf) {
      for (const item of this.ownedOf(caller.session)) busy.add(normalizePathKey(item.worktreePath))
    }
    const jobs = this.ctx.get('jobs')
    for (const session of this.ctx.sessions.list()) {
      if (options?.excludeSelf && session === caller.session) continue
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

  private isSessionIdBusy(sessionId: string): boolean {
    const jobs = this.ctx.get('jobs')
    for (const session of this.ctx.sessions.list()) {
      if (String(session.id) !== sessionId) continue
      const pinned = (this.pinnedSessions.get(session) ?? 0) > 0
      const liveAgent = this.ctx.agents.get(session.id)
      const agentBusy = liveAgent !== undefined && liveAgent.status !== 'idle'
      const jobBusy = jobs?.list(session.id).some(job => job.status === 'running' || job.status === 'stopping') === true
      if (pinned || agentBusy || jobBusy) return true
    }
    return false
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

      // Check submodule administrative directory AND in-progress merge/autostash/sequencer/notes-merge/bisect state
      // in one `rev-parse` call BEFORE `git status` so uninitialized submodule files, worktree-local drafts, and filters stay safe.
      const statePathsOut = await this.git(
        policy,
        worktreePath,
        [
          '--no-optional-locks',
          'rev-parse',
          '--git-path', 'HEAD',
          '--git-path', 'NOTES_MERGE_WORKTREE',
          '--git-path', 'config.worktree',
          '--git-path', 'modules',
          '--git-path', 'MERGE_HEAD',
          '--git-path', 'MERGE_AUTOSTASH',
          '--git-path', 'CHERRY_PICK_HEAD',
          '--git-path', 'REVERT_HEAD',
          '--git-path', 'BISECT_LOG',
          '--git-path', 'BISECT_START',
          '--git-path', 'NOTES_MERGE_PARTIAL',
          '--git-path', 'NOTES_MERGE_REF',
          '--git-path', 'rebase-merge',
          '--git-path', 'rebase-apply',
          '--git-path', 'sequencer',
        ],
        signal,
        [0],
        overrides,
      )
      const stateLines = statePathsOut.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      const headGitPath = stateLines[0]
      let isReftable = false
      if (headGitPath) {
        const headTarget = await this.ctx.fs.resolve(headGitPath, { cwd: worktreePath, signal })
        const headDisk = await fs.readFile(this.ctx.fs.processPath(headTarget), 'utf8')
        isReftable = headDisk.trim() === 'ref: refs/heads/.invalid'
      }

      // `git notes merge --commit` / `--abort` leaves an empty `NOTES_MERGE_WORKTREE` directory behind after deleting
      // `NOTES_MERGE_PARTIAL` and `NOTES_MERGE_REF`; retain whenever `NOTES_MERGE_WORKTREE` is non-empty (or not a directory).
      const notesWorktreeGitPath = stateLines[1]
      if (notesWorktreeGitPath) {
        const notesTarget = await this.ctx.fs.resolve(notesWorktreeGitPath, { cwd: worktreePath, signal })
        const notesPath = this.ctx.fs.processPath(notesTarget)
        const notesStat = await this.ctx.fs.lstat(notesPath, undefined, signal)
        if (notesStat !== undefined) {
          if (notesStat.type !== 'directory') return { state: 'dirty' }
          if ((await fs.readdir(notesPath)).length > 0) return { state: 'dirty' }
        }
      }

      const worktreeRefArgs = isReftable
        ? [
          '--no-optional-locks',
          'for-each-ref',
          '--include-root-refs',
          '--format=%(refname)',
          'MERGE_HEAD',
          'MERGE_AUTOSTASH',
          'CHERRY_PICK_HEAD',
          'REVERT_HEAD',
          'BISECT_HEAD',
          'BISECT_EXPECTED_REV',
          'AUTO_MERGE',
          'NOTES_MERGE_PARTIAL',
          'NOTES_MERGE_REF',
          'refs/bisect',
          'refs/worktree',
          'refs/rewritten',
        ]
        : [
          '--no-optional-locks',
          'for-each-ref',
          '--format=%(refname)',
          'refs/bisect',
          'refs/worktree',
          'refs/rewritten',
        ]
      const worktreeRefs = await this.git(policy, worktreePath, worktreeRefArgs, signal, [0], overrides)
      if (worktreeRefs.stdout.trim().length > 0) return { state: 'dirty' }

      for (const rawGitPath of stateLines.slice(2)) {
        const resolvedTarget = await this.ctx.fs.resolve(rawGitPath, { cwd: worktreePath, signal })
        if ((await this.ctx.fs.lstat(this.ctx.fs.processPath(resolvedTarget), undefined, signal)) !== undefined) {
          return { state: 'dirty' }
        }
      }

      const trackedParentDirs = new Set<string>()
      const hasGitlink = await scanConfinedCommand(
        this.ctx,
        this.limits,
        policy,
        worktreePath,
        gitArgv(['--no-optional-locks', 'ls-files', '--stage', '-z']),
        signal,
        (field) => {
          if (field.startsWith('160000 ')) return false
          const tab = field.indexOf('\t')
          if (tab >= 0) {
            let dir = path.posix.dirname(field.slice(tab + 1))
            while (dir && dir !== '.' && !trackedParentDirs.has(dir)) {
              trackedParentDirs.add(dir)
              dir = path.posix.dirname(dir)
            }
          }
          return true
        },
        overrides,
      )
      if (hasGitlink) return { state: 'dirty' }

      // Retain if any tracked subdirectory contains a nested standalone `.git` repository (which `git status` skips).
      for (const relDir of trackedParentDirs) {
        if ((await this.ctx.fs.lstat(path.join(worktreePath, relDir, '.git'), undefined, signal)) !== undefined) {
          return { state: 'dirty' }
        }
      }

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
    } catch (err) {
      if (signal.aborted) throw err
      return { state: 'error' }
    }
  }

  private async resolveVerifiedGitDir(
    commonDir: string,
    worktreePath: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const dotGitPath = path.join(worktreePath, '.git')
    const dotGitStat = await this.ctx.fs.lstat(dotGitPath, undefined, signal)
    if (dotGitStat?.type !== 'file') return null
    const worktreesPool = path.join(commonDir, 'worktrees')
    const poolStat = await this.ctx.fs.lstat(worktreesPool, undefined, signal)
    if (poolStat?.type !== 'directory') return null

    const rawPointer = await fs.readFile(dotGitPath, 'utf8')
    const match = /^gitdir:\s*(.+)\r?$/m.exec(rawPointer)
    if (!match?.[1]) return null
    const gitDir = path.resolve(worktreePath, match[1].trim())
    const gitDirStat = await this.ctx.fs.lstat(gitDir, undefined, signal)
    if (gitDirStat?.type !== 'directory') return null

    const [realParent, realPool, realDotGit] = await Promise.all([
      fs.realpath(path.dirname(gitDir)),
      fs.realpath(worktreesPool),
      fs.realpath(dotGitPath),
    ])
    if (!samePath(realParent, realPool)) return null

    const backRaw = await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8')
    const realBack = await fs.realpath(path.resolve(gitDir, backRaw.trim()))
    if (!samePath(realBack, realDotGit)) return null
    return gitDir
  }

  private branchOwnerFile(commonDir: string, branch: string): string {
    const hash = createHash('sha256').update(branch).digest('hex')
    return path.join(commonDir, BRANCH_OWNERS_DIR, `${hash}.json`)
  }

  private async readBranchOwner(commonDir: string, branch: string): Promise<string | null> {
    try {
      const ownersDir = path.join(commonDir, BRANCH_OWNERS_DIR)
      const dirStat = await fs.lstat(ownersDir).catch(() => null)
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return null
      const raw = await fs.readFile(this.branchOwnerFile(commonDir, branch), 'utf8').catch(() => '')
      if (!raw) return null
      const parsed = JSON.parse(raw) as { branch?: unknown; ownerSessionId?: unknown }
      if (parsed.branch !== branch || typeof parsed.ownerSessionId !== 'string' || !parsed.ownerSessionId.trim()) {
        return null
      }
      return parsed.ownerSessionId.trim()
    } catch {
      return null
    }
  }

  private async stampBranchOwner(commonDir: string, branch: string, sessionId: string): Promise<void> {
    const commonStat = await fs.lstat(commonDir).catch(() => null)
    if (!commonStat || !commonStat.isDirectory() || commonStat.isSymbolicLink()) return
    const ownersDir = path.join(commonDir, BRANCH_OWNERS_DIR)
    const existingStat = await fs.lstat(ownersDir).catch(() => null)
    if (existingStat && (!existingStat.isDirectory() || existingStat.isSymbolicLink())) return
    if (!existingStat) await fs.mkdir(ownersDir, { recursive: true })
    const targetFile = this.branchOwnerFile(commonDir, branch)
    const tempFile = `${targetFile}.tmp.${process.pid}.${Date.now()}`
    await fs.writeFile(tempFile, `${JSON.stringify({ branch, ownerSessionId: sessionId })}\n`, 'utf8')
    await fs.rename(tempFile, targetFile)
  }

  private async readWorktreeOwner(commonDir: string, worktreePath: string, signal: AbortSignal): Promise<string | null> {
    try {
      const gitDir = await this.resolveVerifiedGitDir(commonDir, worktreePath, signal)
      if (!gitDir) return null
      const raw = await fs.readFile(path.join(gitDir, OWNER_MARKER_FILE), 'utf8').catch(() => '')
      const owner = raw.trim()
      return owner || null
    } catch {
      return null
    }
  }

  private async stampOwnership(
    commonDir: string,
    worktreePath: string,
    branch: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.stampBranchOwner(commonDir, branch, sessionId)
    const gitDir = await this.resolveVerifiedGitDir(commonDir, worktreePath, signal)
    if (!gitDir) return
    const targetFile = path.join(gitDir, OWNER_MARKER_FILE)
    const tempFile = path.join(gitDir, `${OWNER_MARKER_FILE}.tmp.${process.pid}.${Date.now()}`)
    await fs.writeFile(tempFile, `${sessionId}\n`, 'utf8')
    await fs.rename(tempFile, targetFile)
  }

  private async findBranchHolderEntry(
    commonDir: string,
    repositoryRoot: string,
    poolPath: string,
    entries: readonly RegisteredWorktreeEntry[],
    branch: string,
    signal: AbortSignal,
  ): Promise<RegisteredWorktreeEntry | undefined> {
    const direct = entries.find(item => item.fields.includes(`branch refs/heads/${branch}`))
    if (direct) return direct
    const expectedRef = `refs/heads/${branch}`
    for (const item of entries) {
      if (!item.fields.includes('detached')) continue
      const rawPath = path.isAbsolute(item.path) ? path.normalize(item.path) : path.resolve(repositoryRoot, item.path)
      if (samePath(rawPath, poolPath) || !isPathWithin(poolPath, rawPath) || !samePath(path.dirname(rawPath), poolPath)) continue
      const gitDir = await this.resolveVerifiedGitDir(commonDir, rawPath, signal).catch(() => null)
      if (!gitDir) continue
      const rebaseHead = await fs.readFile(path.join(gitDir, 'rebase-merge', 'head-name'), 'utf8')
        .catch(() => fs.readFile(path.join(gitDir, 'rebase-apply', 'head-name'), 'utf8'))
        .catch(() => '')
      if (rebaseHead.trim() === expectedRef) return item
    }
    return undefined
  }

  private async detectSameSessionVivaDrift(
    policy: SandboxExecutionPolicy,
    record: WorktreeRecord,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    try {
      const branchOwner = await this.readBranchOwner(record.commonDir, record.branch)
      if (branchOwner && branchOwner !== sessionId) return null
      const gitDir = await this.resolveVerifiedGitDir(record.commonDir, record.worktreePath, signal)
      if (!gitDir) return null
      const ownerRaw = await fs.readFile(path.join(gitDir, OWNER_MARKER_FILE), 'utf8').catch(() => '')
      const owner = ownerRaw.trim()
      if (owner && owner !== sessionId) return null

      const headRaw = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
      let refName = ''
      if (headRaw === 'ref: refs/heads/.invalid') {
        const sym = await this.git(
          policy,
          record.worktreePath,
          ['--no-optional-locks', 'symbolic-ref', '-q', 'HEAD'],
          signal,
          [0, 1],
        )
        if (sym.exitCode === 0) refName = sym.stdout.trim()
      } else if (headRaw.startsWith('ref: ')) {
        refName = headRaw.slice('ref: '.length).trim()
      }
      if (!refName.startsWith(`refs/heads/${BRANCH_PREFIX}`)) return null
      const nextBranch = refName.slice('refs/heads/'.length)
      const nextBranchOwner = await this.readBranchOwner(record.commonDir, nextBranch)
      if (nextBranchOwner && nextBranchOwner !== sessionId) return null
      return nextBranch
    } catch {
      return null
    }
  }

  private async inspectCheckoutState(
    policy: SandboxExecutionPolicy,
    record: WorktreeRecord,
    signal: AbortSignal,
    expectedSessionId?: string,
  ): Promise<CheckoutDiskState> {
    if (expectedSessionId) {
      const branchOwner = await this.readBranchOwner(record.commonDir, record.branch)
      if (branchOwner && branchOwner !== expectedSessionId) return 'superseded'
    }
    const dirStat = await this.ctx.fs.lstat(record.worktreePath, undefined, signal)
    if (dirStat === undefined) return 'missing'
    if (dirStat.type !== 'directory') return 'foreign'

    try {
      const gitDir = await this.resolveVerifiedGitDir(record.commonDir, record.worktreePath, signal)
      if (!gitDir) return 'foreign'

      if (expectedSessionId) {
        const ownerRaw = await fs.readFile(path.join(gitDir, OWNER_MARKER_FILE), 'utf8').catch(() => '')
        const owner = ownerRaw.trim()
        if (owner && owner !== expectedSessionId) return 'superseded'
      }

      const headRaw = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
      const expectedRef = `refs/heads/${record.branch}`
      if (headRaw !== `ref: ${expectedRef}`) {
        if (headRaw === 'ref: refs/heads/.invalid') {
          const sym = await this.git(
            policy,
            record.worktreePath,
            ['--no-optional-locks', 'symbolic-ref', '-q', 'HEAD'],
            signal,
            [0, 1],
          )
          // Symbolic HEAD pointing to another branch is always foreign, even if stale rebase state remains.
          if (sym.exitCode === 0) {
            signal.throwIfAborted()
            return sym.stdout.trim() === expectedRef ? 'healthy' : 'foreign'
          }
        } else if (headRaw.startsWith('ref:') || !/^[0-9a-f]{40,64}$/i.test(headRaw)) {
          // Only a detached commit OID HEAD may consult `rebase-merge/head-name` or `rebase-apply/head-name`.
          return 'foreign'
        }
        const rebaseHead = await fs.readFile(path.join(gitDir, 'rebase-merge', 'head-name'), 'utf8')
          .catch(() => fs.readFile(path.join(gitDir, 'rebase-apply', 'head-name'), 'utf8'))
          .catch(() => '')
        if (rebaseHead.trim() !== expectedRef) return 'foreign'
      }

      signal.throwIfAborted()
      return 'healthy'
    } catch (err) {
      if (signal.aborted) throw err
      return 'foreign'
    }
  }

  private async rollbackFreshWorktree(
    policy: SandboxExecutionPolicy,
    repositoryRoot: string,
    destination: string,
    branch: string,
    baseCommit: string,
  ): Promise<void> {
    const cleanupSignal = new AbortController().signal
    try {
      const destStat = await this.ctx.fs.lstat(destination, undefined, cleanupSignal)
      let removedCheckout = destStat === undefined

      if (destStat === undefined) {
        const entries = await this.listWorktrees(policy, repositoryRoot, cleanupSignal).catch(() => [] as RegisteredWorktreeEntry[])
        const matched = await this.findMatchingEntry(repositoryRoot, destination, entries, cleanupSignal)
        if (matched && !matched.fields.some(f => f === 'locked' || f.startsWith('locked '))) {
          await this.git(policy, repositoryRoot, ['worktree', 'remove', '--', destination], cleanupSignal, [0, 128]).catch(() => {})
        }
      } else if (destStat.type === 'directory') {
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
    sessionId: string,
    signal: AbortSignal,
  ): Promise<RestoreAttemptOutcome> {
    const branchOwner = await this.readBranchOwner(record.commonDir, record.branch)
    if (branchOwner && branchOwner !== sessionId) {
      return { ok: false, reason: '原隔离工作树已被后续接管会话复用，当前旧会话已停用对该目录的写权限' }
    }
    const branchExists = await this.git(
      policy,
      record.repositoryRoot,
      ['--no-optional-locks', 'show-ref', '--verify', '--quiet', `refs/heads/${record.branch}`],
      signal,
      [0, 1],
    )
    if (branchExists.exitCode !== 0) {
      return { ok: false, reason: `分支 ${record.branch} 已不存在` }
    }

    const poolPath = await this.verifyPhysicalPool(policy, record.repositoryRoot, signal, {
      requireUntracked: true,
      strictOnInvalid: false,
    })
    if (!poolPath) {
      return { ok: false, reason: '工作树池目录校验未通过' }
    }
    if (!isPathWithin(poolPath, record.worktreePath) || samePath(poolPath, record.worktreePath) || !samePath(path.dirname(record.worktreePath), poolPath)) {
      return { ok: false, reason: '原工作树路径不在当前仓库工作树池内' }
    }
    if ((await this.ctx.fs.lstat(record.worktreePath, undefined, signal)) !== undefined) {
      return { ok: false, reason: '原工作树路径已被其他文件或目录占用' }
    }

    const entries = await this.listWorktrees(policy, record.repositoryRoot, signal)
    const stale = await this.findMatchingEntry(record.repositoryRoot, record.worktreePath, entries, signal)
    if (stale) {
      // Preserve surviving Git registration (index, worktree refs, `git worktree repair` link) if the user moved the directory.
      return {
        ok: false,
        reason: '原工作树目录不在原位，但 Git 工作树注册仍保留（若你移动了该目录，可执行 git worktree repair 修复连接）',
      }
    }

    const branchHolder = entries.find(item => item.fields.includes(`branch refs/heads/${record.branch}`))
    if (branchHolder) {
      return { ok: false, reason: `分支 ${record.branch} 当前已在另一工作树（${branchHolder.path}）检出` }
    }

    try {
      await ensureConfinedPoolDir(this.ctx, this.limits, policy, record.repositoryRoot, poolPath, signal)
      const overrides = await this.filterOverrides(policy, record.repositoryRoot, signal)
      await this.git(
        policy,
        record.repositoryRoot,
        ['--work-tree', record.repositoryRoot, 'worktree', 'add', '--', record.worktreePath, record.branch],
        signal,
        [0],
        overrides,
      )
      await this.stampOwnership(record.commonDir, record.worktreePath, record.branch, sessionId, signal)
      return { ok: true }
    } catch (err) {
      if (signal.aborted) throw err
      const detail = err instanceof Error ? err.message : String(err)
      return { ok: false, reason: detail }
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

  private async pickUnusedDirectoryOnly(
    poolPath: string,
    sessionId: string,
    requestedName: string,
    signal: AbortSignal,
  ): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = allocateWorktreeNames(sessionId, requestedName)
      const destPath = path.join(poolPath, candidate.directoryName)
      if ((await this.ctx.fs.lstat(destPath, undefined, signal)) !== undefined) continue
      return destPath
    }
    throw new Error('无法分配不冲突的工作树目录名称，请稍后重试。')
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
