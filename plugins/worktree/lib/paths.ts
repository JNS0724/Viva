import fs from 'node:fs'
import path from 'node:path'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { WORKTREE_POOL_DIR, type WorktreeRecord } from './types.ts'

export const MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
])

const pathFor = (platform: string) => (platform === 'win32' ? path.win32 : path.posix)
const foldsReservedNames = (platform: string) => platform === 'win32' || platform === 'darwin'

/**
 * Normalize canonical (`realpath`-resolved) paths for identity & containment checks.
 * Preserves segment case so case-sensitive volumes on macOS/Windows keep distinct directories separate
 * (on case-insensitive volumes `ctx.fs.resolve` / `realpath` already canonicalizes existing segments' on-disk case),
 * while normalizing separators and Windows drive-letter case (`c:\...` -> `C:\...`).
 */
export function normalizePathKey(target: string, platform: string = process.platform): string {
  const p = pathFor(platform)
  const normal = p.normalize(target)
  const root = p.parse(normal).root
  const trimmed = normal.length > root.length ? normal.replace(/[\\/]+$/, '') : normal
  if (platform === 'win32' && /^[a-z]:/i.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`
  }
  return trimmed
}

export function samePath(a: string, b: string, platform: string = process.platform): boolean {
  return normalizePathKey(a, platform) === normalizePathKey(b, platform)
}

export function isPathWithin(parent: string, child: string, platform: string = process.platform): boolean {
  const base = normalizePathKey(parent, platform)
  const sub = normalizePathKey(child, platform)
  if (base === sub) return true
  const sep = pathFor(platform).sep
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`
  return sub.startsWith(prefix)
}

/** Reject direct file-tool mutations targeting `.git` files, hooks, config, or administrative directories (case-folded on macOS/Windows). */
export function isGitMetadataPath(targetPath: string, platform: string = process.platform): boolean {
  const p = pathFor(platform)
  const normal = p.normalize(targetPath)
  const segments = normal.split(/[\\/]+/)
  return segments.some(segment => (foldsReservedNames(platform) ? segment.toLowerCase() === '.git' : segment === '.git'))
}

/** Extract raw file paths a mutating tool call intends to touch. */
export function extractMutationPaths(toolName: string, rawArgs: unknown): string[] {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs as Record<string, unknown> : {}
  if (toolName === 'write' || toolName === 'edit') {
    return typeof args.file_path === 'string' && args.file_path.trim().length > 0 ? [args.file_path] : []
  }
  if (toolName === 'str_replace_editor') {
    if (args.command === 'view') return []
    return typeof args.path === 'string' && args.path.trim().length > 0 ? [args.path] : []
  }
  if (toolName === 'apply_patch') {
    if (typeof args.input !== 'string' || args.input.trim().length === 0) return []
    try {
      const operations = parsePatch(args.input)
      const paths: string[] = []
      for (const op of operations) {
        paths.push(op.path)
        if (op.kind === 'update' && op.moveTo !== undefined) paths.push(op.moveTo)
      }
      return paths
    } catch {
      // Let apply_patch report its own structured PatchParseError on malformed syntax.
      return []
    }
  }
  return []
}

function defaultHasGitMarker(dir: string): boolean {
  try {
    return fs.lstatSync(path.join(dir, '.git')) !== undefined
  } catch {
    return false
  }
}

/**
 * Detect standalone Git metadata directories (`git init --bare`, `git init --separate-git-dir=...`, or `.git/worktrees/<id>`)
 * that have no `.git` path segment of their own. Uses `statSync` on `objects` and `refs` (matching Git's `is_git_directory`
 * in `setup.c`, which accepts symlinks pointing to directories) and covers linked worktree dirs with `HEAD` + `commondir`.
 */
function defaultIsGitAdminDir(dir: string): boolean {
  try {
    const head = fs.lstatSync(path.join(dir, 'HEAD'))
    if (!head.isFile() && !head.isSymbolicLink()) return false
    try {
      const objects = fs.statSync(path.join(dir, 'objects'))
      const refs = fs.statSync(path.join(dir, 'refs'))
      if (objects.isDirectory() && refs.isDirectory()) return true
    } catch {
      // Check linked worktree / commondir layout next.
    }
    const commondir = fs.lstatSync(path.join(dir, 'commondir'))
    return commondir.isFile() || commondir.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Walk upward from `startDir` (inclusive) to `stopAtDir` (inclusive, or filesystem root when omitted)
 * to find the nearest `.git` marker.
 */
export function findNearestGitRoot(
  startDir: string,
  stopAtDir?: string,
  {
    platform = process.platform,
    hasGitMarker = defaultHasGitMarker,
  }: {
    platform?: string
    hasGitMarker?: (dir: string) => boolean
  } = {},
): string | null {
  if (stopAtDir !== undefined && !isPathWithin(stopAtDir, startDir, platform)) return null
  const p = pathFor(platform)
  let current = p.normalize(startDir)
  while (true) {
    if (hasGitMarker(current)) return current
    if (stopAtDir !== undefined && samePath(current, stopAtDir, platform)) return null
    const parent = p.dirname(current)
    if (parent === current) return null
    if (stopAtDir !== undefined && !isPathWithin(stopAtDir, parent, platform)) return null
    current = parent
  }
}

function findNearestGitAdminDir(
  startDir: string,
  {
    platform = process.platform,
    isGitAdminDir = defaultIsGitAdminDir,
  }: {
    platform?: string
    isGitAdminDir?: (dir: string) => boolean
  } = {},
): string | null {
  const p = pathFor(platform)
  let current = p.normalize(startDir)
  while (true) {
    if (isGitAdminDir(current)) return current
    const parent = p.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** If `checkoutRoot` is `<sourceRepo>/.agents/worktrees/<entry>`, recover `<sourceRepo>` and `<entry>`. */
export function parseManagedWorktreeRoot(
  checkoutRoot: string,
  platform: string = process.platform,
): { sourceRepo: string; entryName: string } | null {
  const p = pathFor(platform)
  const normal = p.normalize(checkoutRoot).replace(/[\\/]+$/, '')
  const entryName = p.basename(normal)
  const worktreesDir = p.dirname(normal)
  const agentsDir = p.dirname(worktreesDir)
  const sourceRepo = p.dirname(agentsDir)
  const poolMatch = foldsReservedNames(platform)
    ? p.basename(agentsDir).toLowerCase() === '.agents' && p.basename(worktreesDir).toLowerCase() === 'worktrees'
    : p.basename(agentsDir) === '.agents' && p.basename(worktreesDir) === 'worktrees'
  if (!poolMatch || !entryName || sourceRepo === agentsDir) return null
  return { sourceRepo, entryName }
}

export type WriteGuardDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

/**
 * Check whether a canonical target path may be mutated by the calling session.
 * - Outside `workspaceRoot`: defer to the platform/fs sandbox policy.
 * - Direct `.git` path or standalone/separate/bare Git metadata directory: always deny.
 * - Inside an owned worktree of this session (with no unregistered nested `.git` below it): allow.
 * - Inside an outer Git repository whose `.git` root sits above `workspaceRoot`: deny and instruct opening the repo root.
 * - Inside a non-Git folder under `workspaceRoot`: allow.
 * - Inside any other Git checkout (primary checkout, user worktree, or another session's worktree): deny with guidance.
 */
export function checkWriteTarget({
  targetPath,
  workspaceRoot,
  ownedWorktrees,
  platform = process.platform,
  hasGitMarker = defaultHasGitMarker,
  isGitAdminDir = defaultIsGitAdminDir,
}: {
  targetPath: string
  workspaceRoot: string
  ownedWorktrees: readonly WorktreeRecord[]
  platform?: string
  hasGitMarker?: (dir: string) => boolean
  isGitAdminDir?: (dir: string) => boolean
}): WriteGuardDecision {
  const p = pathFor(platform)
  if (isGitMetadataPath(targetPath, platform)) {
    return {
      allowed: false,
      reason: `禁止通过文件工具直接修改 .git 元数据（${targetPath}）；请在隔离工作树中通过 git 命令提交或管理版本。`,
    }
  }
  if (ownedWorktrees.some(item => isPathWithin(item.commonDir, targetPath, platform))) {
    return {
      allowed: false,
      reason: `禁止通过文件工具直接修改 Git 共享元数据目录（${targetPath}）；请在隔离工作树中通过 git 命令操作。`,
    }
  }

  const markerCache = new Map<string, boolean>()
  const cachedHasGit = (dir: string): boolean => {
    const key = normalizePathKey(dir, platform)
    const hit = markerCache.get(key)
    if (hit !== undefined) return hit
    const value = hasGitMarker(dir)
    markerCache.set(key, value)
    return value
  }

  const adminCache = new Map<string, boolean>()
  const cachedIsAdmin = (dir: string): boolean => {
    const key = normalizePathKey(dir, platform)
    const hit = adminCache.get(key)
    if (hit !== undefined) return hit
    const value = isGitAdminDir(dir)
    adminCache.set(key, value)
    return value
  }

  const normalizedTarget = p.normalize(targetPath)
  const parentDir = p.dirname(normalizedTarget)
  const adminDir = cachedIsAdmin(normalizedTarget)
    ? normalizedTarget
    : findNearestGitAdminDir(parentDir, { platform, isGitAdminDir: cachedIsAdmin })
  if (adminDir !== null) {
    return {
      allowed: false,
      reason: `禁止通过文件工具直接修改独立 Git 元数据目录（${adminDir}）；请在隔离工作树中通过 git 命令操作。`,
    }
  }

  // Pick the deepest owned worktree containing targetPath, if any.
  const matchingOwned = ownedWorktrees
    .filter(item => isPathWithin(item.worktreePath, targetPath, platform))
    .sort((a, b) => b.worktreePath.length - a.worktreePath.length)[0]

  if (matchingOwned) {
    // Ensure there is no unregistered nested repository strictly below the owned worktree root.
    if (samePath(parentDir, matchingOwned.worktreePath, platform)) return { allowed: true }
    const nestedGit = findNearestGitRoot(parentDir, matchingOwned.worktreePath, { platform, hasGitMarker: cachedHasGit })
    if (nestedGit === null || samePath(nestedGit, matchingOwned.worktreePath, platform)) {
      return { allowed: true }
    }
    const relNested = p.relative(workspaceRoot, nestedGit).split(p.sep).join('/') || '.'
    return {
      allowed: false,
      reason: `目标路径位于未单独隔离的嵌套 Git 仓库（${nestedGit}）内。请先调用 prepare_worktree(${JSON.stringify({ repo: relNested })}) 为该子仓库创建隔离工作树。`,
    }
  }

  // Probe upward including ancestors above `workspaceRoot` (and external writable paths such as `/tmp` or full-access paths)
  // so neither outer repositories nor external Git checkouts can be directly overwritten without isolation.
  const gitRoot = findNearestGitRoot(parentDir, undefined, { platform, hasGitMarker: cachedHasGit })
  if (gitRoot === null) return { allowed: true }

  if (!isPathWithin(workspaceRoot, gitRoot, platform)) {
    if (isPathWithin(gitRoot, workspaceRoot, platform)) {
      return {
        allowed: false,
        reason: `当前工作区（${workspaceRoot}）是外层 Git 仓库（${gitRoot}）的子目录，沙盒无法在外层仓库创建隔离工作树；为防止后台任务直接修改原检出文件，请将工作区切换到仓库根目录（${gitRoot}）。`,
      }
    }
    return {
      allowed: false,
      reason: `目标路径位于当前工作区之外的 Git 仓库（${gitRoot}）内，禁止直接修改外部仓库检出文件（${targetPath}）。`,
    }
  }

  // If the target fell inside another session's `.agents/worktrees/<entry>`, map back to its source repository.
  const managed = parseManagedWorktreeRoot(gitRoot, platform)
  const sourceRepo = managed && isPathWithin(workspaceRoot, managed.sourceRepo, platform) ? managed.sourceRepo : gitRoot
  const existingForRepo = ownedWorktrees.find(item => samePath(item.repositoryRoot, sourceRepo, platform))

  if (existingForRepo) {
    const relFile = p.relative(gitRoot, normalizedTarget)
    const mappedTarget = p.join(existingForRepo.worktreePath, relFile)
    return {
      allowed: false,
      reason: `禁止直接修改原检出或其他会话的工作树（${targetPath}）。本会话已拥有该仓库的隔离工作树，请改为修改副本路径：${mappedTarget}（注意：对副本中已有文件调用 edit 或覆盖式 write 前，必须先对该副本路径调用 read）。`,
    }
  }

  const relRepo = p.relative(p.normalize(workspaceRoot), p.normalize(sourceRepo)).split(p.sep).join('/') || '.'
  return {
    allowed: false,
    reason: `禁止直接修改 Git 仓库检出目录（${targetPath}）。请先调用 prepare_worktree(${JSON.stringify({ repo: relRepo })}) 创建本会话专属工作树（位于 ${WORKTREE_POOL_DIR} 下），再对返回的 worktreePath 中文件先 read 后修改。`,
  }
}
