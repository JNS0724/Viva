import type { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {
  SubprocessCollect,
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputReader,
} from '@deepseek-ai/dsh-subprocess'
import { deadline } from '@deepseek-ai/dsh-timeout'

export interface ProcessLimits {
  readonly timeoutMs: number
  readonly graceMs: number
  readonly maxOutputBytes: number
}

export const DEFAULT_PROCESS_LIMITS: ProcessLimits = Object.freeze({
  timeoutMs: 300_000,
  graceMs: 3_000,
  maxOutputBytes: 65_536,
})

export const POPULATING_MARKER_FILE = 'viva-populating'
export const READY_MARKER_FILE = 'viva-ready'

/** Clear inherited Git selectors so every subprocess inspects the exact directory it was given. */
const CLEAN_GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
].map(key => [key, undefined]))

/**
 * Confined Node child script that ensures `<poolPath>` exists with a non-overwritten `.gitignore` (`*\n`)
 * and exclusively claims `<destination>` inside the calling session's OS sandbox.
 */
const ALLOCATE_WORKTREE_DIR = `
import fs from 'node:fs/promises';
import path from 'node:path';
async function main() {
  const [poolPath, destination] = process.argv.slice(1);
  await fs.mkdir(poolPath, { recursive: true });
  try {
    await fs.writeFile(path.join(poolPath, '.gitignore'), '*\\n', { flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  await fs.mkdir(destination);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`

/**
 * Confined Node child script that NEVER performs recursive deletion:
 * - removes `targetDir` via `fs.rmdir` only when completely empty (`[]`), or
 * - when `allowDotGitStub === '1'`, unlinks a regular `.git` pointer file only if `.git` is the sole entry, then `fs.rmdir`.
 */
const REMOVE_STUB_WORKTREE_DIR = `
import fs from 'node:fs/promises';
import path from 'node:path';
async function main() {
  const [targetDir, allowDotGitStub] = process.argv.slice(1);
  let stat;
  try {
    stat = await fs.lstat(targetDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  const entries = await fs.readdir(targetDir);
  if (entries.length === 0) {
    await fs.rmdir(targetDir);
    return;
  }
  if (allowDotGitStub === '1' && entries.length === 1 && entries[0] === '.git') {
    const dotGit = path.join(targetDir, '.git');
    const dotStat = await fs.lstat(dotGit);
    if (dotStat.isFile() && !dotStat.isSymbolicLink()) {
      await fs.unlink(dotGit);
      await fs.rmdir(targetDir);
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`

/**
 * Confined Node child script that writes `viva-populating` or `viva-ready` inside `<commonDir>/worktrees/<id>`
 * under the session's OS sandbox after verifying physical non-symlink directory structure and bidirectional gitdir pointers.
 */
const WRITE_CHECKOUT_MARKER = `
import fs from 'node:fs/promises';
import path from 'node:path';
async function main() {
  const [worktreePath, commonDir, mode] = process.argv.slice(1);
  const wtStat = await fs.lstat(worktreePath);
  if (!wtStat.isDirectory() || wtStat.isSymbolicLink()) throw new Error('worktreePath is not a physical directory');
  const dotGitPath = path.join(worktreePath, '.git');
  const dotStat = await fs.lstat(dotGitPath);
  if (!dotStat.isFile() || dotStat.isSymbolicLink()) throw new Error('.git is not a regular file');
  const ptrRaw = await fs.readFile(dotGitPath, 'utf8');
  const match = /^gitdir:\\s*(.+)\\r?$/m.exec(ptrRaw);
  if (!match?.[1]) throw new Error('invalid .git pointer');
  const gitDir = path.resolve(worktreePath, match[1].trim());
  const worktreesDir = path.join(commonDir, 'worktrees');
  const poolStat = await fs.lstat(worktreesDir);
  if (!poolStat.isDirectory() || poolStat.isSymbolicLink()) throw new Error('commonDir/worktrees is not a physical directory');
  const gitDirStat = await fs.lstat(gitDir);
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) throw new Error('admin gitDir is not a physical directory');
  const [realParent, realPool, realDotGit] = await Promise.all([
    fs.realpath(path.dirname(gitDir)),
    fs.realpath(worktreesDir),
    fs.realpath(dotGitPath),
  ]);
  if (realParent !== realPool) throw new Error('admin gitDir is not a direct child of commonDir/worktrees');
  const backRaw = await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8');
  const realBack = await fs.realpath(path.resolve(gitDir, backRaw.trim()));
  if (realBack !== realDotGit) throw new Error('admin gitdir back-pointer mismatch');

  const markerName = mode === 'ready' ? '${READY_MARKER_FILE}' : '${POPULATING_MARKER_FILE}';
  const markerPath = path.join(gitDir, markerName);
  try {
    await fs.writeFile(markerPath, '1\\n', { flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    const existing = await fs.lstat(markerPath);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('marker path is not a regular file');
  }
  if (mode === 'ready') {
    const popPath = path.join(gitDir, '${POPULATING_MARKER_FILE}');
    try {
      const popStat = await fs.lstat(popPath);
      if (popStat.isFile() && !popStat.isSymbolicLink()) await fs.unlink(popPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`

export function gitArgv(args: readonly string[], gitCommand = 'git'): [string, ...string[]] {
  return [gitCommand, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args]
}

export async function runConfinedCommand(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  cwd: string,
  argv: readonly [string, ...string[]],
  signal: AbortSignal,
  allowedExitCodes: readonly number[] = [0],
  env: NodeJS.ProcessEnv = {},
): Promise<{ stdout: string; exitCode: number }> {
  using timeout = deadline(signal, limits.timeoutMs, 'WORKTREE_TIMEOUT')
  const child = await spawnConfined(ctx, limits, policy, cwd, argv, timeout.signal, env, { maxBytes: limits.maxOutputBytes })
  try {
    const outcome = await child.done
    timeout.signal.throwIfAborted()
    const captured = child.collected as Required<SubprocessCollectedOutputs>
    const exitCode = checkExitCode(outcome, captured.stderr, allowedExitCodes)
    const stdout = captured.stdout.readFrom(0)
    if (stdout.lossy) throw new Error('worktree command output exceeded maxOutputBytes')
    return { stdout: stdout.text, exitCode }
  } finally {
    child.terminate()
    await child.waitForExit()
  }
}

export async function scanConfinedCommand(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  cwd: string,
  argv: readonly [string, ...string[]],
  signal: AbortSignal,
  onField: (field: string) => boolean,
  env: NodeJS.ProcessEnv = {},
): Promise<boolean> {
  using timeout = deadline(signal, limits.timeoutMs, 'WORKTREE_TIMEOUT')
  const child = await spawnConfined(ctx, limits, policy, cwd, argv, timeout.signal, env, 'pipe')
  try {
    const stdout = child.stdout as Readable
    stdout.setEncoding('utf8')
    let pending = ''
    let stopped = false
    for await (const chunk of stdout as AsyncIterable<string>) {
      const fields = (pending + chunk).split('\0')
      pending = fields.splice(-1).join('')
      if (!fields.every(field => onField(field))) {
        stopped = true
        break
      }
    }
    if (stopped) {
      child.terminate()
      await Promise.allSettled([child.done])
      timeout.signal.throwIfAborted()
      return true
    }
    const outcome = await child.done
    timeout.signal.throwIfAborted()
    checkExitCode(outcome, child.collected.stderr as SubprocessOutputReader, [0])
    return false
  } finally {
    child.terminate()
    await Promise.allSettled([child.done])
    await child.waitForExit()
  }
}

export async function allocatePoolCheckoutDir(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  repositoryRoot: string,
  poolPath: string,
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  await runConfinedCommand(
    ctx,
    limits,
    policy,
    repositoryRoot,
    [process.execPath, '--input-type=module', '-e', ALLOCATE_WORKTREE_DIR, poolPath, destination],
    signal,
    [0],
    { ELECTRON_RUN_AS_NODE: '1' },
  )
}

export async function removeStubCheckoutDir(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  repositoryRoot: string,
  targetDir: string,
  allowDotGitStub: boolean,
  signal: AbortSignal,
): Promise<void> {
  await runConfinedCommand(
    ctx,
    limits,
    policy,
    repositoryRoot,
    [process.execPath, '--input-type=module', '-e', REMOVE_STUB_WORKTREE_DIR, targetDir, allowDotGitStub ? '1' : '0'],
    signal,
    [0],
    { ELECTRON_RUN_AS_NODE: '1' },
  )
}

export async function writeConfinedCheckoutMarker(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  repositoryRoot: string,
  worktreePath: string,
  commonDir: string,
  mode: 'populating' | 'ready',
  signal: AbortSignal,
): Promise<void> {
  await runConfinedCommand(
    ctx,
    limits,
    policy,
    repositoryRoot,
    [process.execPath, '--input-type=module', '-e', WRITE_CHECKOUT_MARKER, worktreePath, commonDir, mode],
    signal,
    [0],
    { ELECTRON_RUN_AS_NODE: '1' },
  )
}

async function spawnConfined(
  ctx: Context,
  limits: ProcessLimits,
  policy: SandboxExecutionPolicy,
  cwd: string,
  argv: readonly [string, ...string[]],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  stdout: 'pipe' | SubprocessCollect,
): Promise<SubprocessHandle> {
  signal.throwIfAborted()
  const program = await ctx.subprocess.resolveExecutable(argv[0], undefined, signal)
  const command = [program, ...argv.slice(1)]
  const wrapped = policy.mode === 'danger-full-access'
    ? command
    : (await ctx.sandbox.confine(command, { ...policy, mode: policy.mode }, signal)).argv
  signal.throwIfAborted()
  return ctx.subprocess.spawn({
    argv: wrapped,
    cwd,
    env: { ...CLEAN_GIT_ENV, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_LAZY_FETCH: '1', ...env },
    signal,
    graceMs: limits.graceMs,
    stdio: { stdin: 'ignore', stdout, stderr: { maxBytes: limits.maxOutputBytes } },
  })
}

function checkExitCode(
  outcome: SubprocessOutcome,
  stderr: SubprocessOutputReader,
  allowedExitCodes: readonly number[],
): number {
  if (outcome.exitCode === null || !allowedExitCodes.includes(outcome.exitCode)) {
    const detail = stderr.readFrom(0).text.trim()
    throw new Error(`git/worktree command failed (${outcome.signal ?? outcome.exitCode})${detail ? `: ${detail}` : ''}`)
  }
  return outcome.exitCode
}
