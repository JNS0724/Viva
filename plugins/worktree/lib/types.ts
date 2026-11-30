/** Shared types for Viva's session-isolated Git worktree plugin. */

export const CREATED_RECORD = 'plugin:viva-worktree/created'
export const WORKTREE_POOL_DIR = '.agents/worktrees'
export const BRANCH_PREFIX = 'viva/'

export interface WorktreeRecord {
  readonly repositoryRoot: string
  readonly commonDir: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseCommit: string
}

export interface PrepareWorktreeResult {
  readonly worktreePath: string
  readonly branch: string
  readonly baseCommit: string
  readonly repositoryRoot: string
  readonly reused: boolean
}

export interface CleanedWorktreeEntry {
  readonly repo: string
  readonly worktree: string
  readonly branch: string
}

export interface SkippedWorktreeEntry extends CleanedWorktreeEntry {
  readonly reason: 'active' | 'dirty' | 'locked' | 'error'
}

export interface CleanupWorktreesResult {
  readonly dryRun: boolean
  readonly removed: CleanedWorktreeEntry[]
  readonly skipped: SkippedWorktreeEntry[]
}
