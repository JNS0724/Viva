/**
 * viva-worktree: keeps concurrent background sessions from overwriting primary checkouts or each other's code.
 * - Sessions keep their top-level workspace `cwd` unchanged so multi-repo navigation and `git add`/`git commit`
 *   stay inside the standing workspace boundary without extra approval prompts across macOS, Linux, and Windows.
 * - `prepare_worktree` allocates per-session checkouts under `<repoRoot>/.agents/worktrees/<name>` on `viva/<name>`
 *   branches and records ownership in the session's durable plugin log.
 * - `tools/pre-execute` blocks `working_directory({ cd })` and denies file-tool mutations inside any Git repository
 *   or Git metadata directory outside the calling session's own worktrees.
 * - `cleanup_worktrees` provides an on-demand manual cleanup entry callable from the main conversation.
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-jobs'
import { createUserMessage, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { LONG_TOOL_TIMEOUT_MS } from '../../src/shared/request-budget.ts'
import { WorktreeManager } from './lib/git.ts'
import { checkWriteTarget, extractMutationPaths, MUTATION_TOOLS, samePath } from './lib/paths.ts'
import { vivaWorktreeProjection } from './lib/projection.ts'

export const name = 'viva-worktree'
export const inject = [
  'agents',
  'sessions',
  'tools',
  'fs',
  'subprocess',
  'sandbox',
  'sandboxPolicy',
  'workingDirectory',
  'sessionProjections',
  'systemPrompt',
]
export const Config = z.object({})

const PREPARE_TIMEOUT_MS = 300_000

const WORKTREE_PROMPT_GUIDE = [
  '工作区代码仓写隔离规则：',
  '1. 会话工作目录固定保持在顶层工作区，不要调用 working_directory 切换目录；只读查阅文件或搜索代码可直接在原仓库路径进行。',
  '2. 需要修改任何 Git 仓库内的文件前，必须先调用 prepare_worktree（单仓传 repo: "."，多仓传相对工作区根的子目录如 repo: "repo-a"；若收到同线续接提示给出了原隔离分支，务必传入 reuseBranch 原地接管原分支，严禁另建平行分支）获取本会话专属的隔离工作树路径 worktreePath。',
  '3. 所有代码写入（先对 worktreePath 下的目标文件调用 read，再调用 edit 或 write）、构建与测试命令（在 bash / pwsh 中指定 workdir 为 worktreePath）以及 git add / git commit 均必须在该 worktreePath 内执行；严禁通过 shell 命令直接修改原检出或其他会话的工作树，也严禁在隔离工作树内执行 git checkout / git switch 切换分支。',
  '4. 任务结束前将已验证的改动提交到当前隔离分支（分支名将由系统在任务汇报中自动附带）；若留有未提交改动，在最终答复中简要说明原因。',
].join('\n')

const pluginNote = (text: string) => createUserMessage({
  source: { kind: name } as unknown as MessageSource,
  content: [{ type: 'text', text }],
})

export async function apply(ctx: Context): Promise<void> {
  const projection = await ctx.sessionProjections.register(vivaWorktreeProjection)
  const manager = new WorktreeManager(ctx, projection)

  ctx.systemPrompt.section({
    name: 'viva:worktree',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WRITE') + 1,
    interpolate: false,
    text: ({ scope }) => (ctx.tools.get('prepare_worktree', scope) === undefined ? '' : WORKTREE_PROMPT_GUIDE),
  })

  ctx.tools.register(defineTool({
    name: 'prepare_worktree',
    timeoutMs: PREPARE_TIMEOUT_MS,
    description: '在指定 Git 仓库的 .agents/worktrees/ 下为当前会话创建（或复用已有的）独立分支工作树，不改变当前会话的工作目录。修改任何 Git 仓库中的文件前必须先调用本工具，并在返回的 worktreePath 内完成先 read 后 edit/write、测试及 git commit。',
    parameters: {
      repo: {
        type: 'string',
        description: '目标 Git 仓库相对于当前工作区根目录的路径（多仓工作区传子仓目录如 "repo-a"，单仓工作区可省略或传 "."）。',
      },
      name: {
        type: 'string',
        description: '可选的简短英文短横线任务标识（如 "fix-login-retry"），用于拼接生成分支名与工作树目录名。',
      },
      from: {
        type: 'string',
        description: '新建工作树的起始本地提交、分支或标签，默认 "HEAD"（不执行远端 fetch）。',
      },
      reuseBranch: {
        type: 'string',
        description: '可选：续接前序任务遗留的 viva/* 隔离分支名称（如 "viva/fix-login-a1b2"）；若原工作树目录仍在且空闲则原地无损接管（保留未提交与忽略文件），若目录已清理则按原分支重新检出。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          worktreePath: { type: 'string', required: true },
          branch: { type: 'string', required: true },
          baseCommit: { type: 'string', required: true },
          repositoryRoot: { type: 'string', required: true },
          reused: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('prepare_worktree requires a calling agent')
      return await manager.prepareWorktree(exec.agent, args, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'cleanup_worktrees',
    timeoutMs: LONG_TOOL_TIMEOUT_MS,
    description: '按需清理当前工作区（或指定仓库）下 .agents/worktrees/ 中已空闲且完全干净的 viva/* 工作树目录，释放磁盘空间。省略 repo 时扫描工作区前 3 层目录及当前已加载会话记录中的仓库；所有 Git 分支、运行中会话或后台任务占用的工作树、含子模块的检出，以及含未提交、未跟踪或被 Git 忽略本地文件的目录均会安全保留。',
    parameters: {
      repo: {
        type: 'string',
        description: '可选：仅清理指定仓库（相对当前工作区根目录路径，不限目录深度；已关闭会话的超过 3 层深层仓库可通过此参数指定）；省略时自动扫描工作区前 3 层目录及当前已加载会话关联仓库。',
      },
      dryRun: {
        type: 'boolean',
        description: '为 true 时仅预览哪些工作树可清理、哪些因活跃/非空/锁定/异常而保留，不实际删除目录；默认 false。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dryRun: { type: 'boolean', required: true },
          removed: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                repo: { type: 'string', required: true },
                worktree: { type: 'string', required: true },
                branch: { type: 'string', required: true },
              },
            },
          },
          skipped: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                repo: { type: 'string', required: true },
                worktree: { type: 'string', required: true },
                branch: { type: 'string', required: true },
                reason: { type: 'string', required: true, enum: ['active', 'dirty', 'locked', 'error'] },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('cleanup_worktrees requires a calling agent')
      return await manager.cleanupWorktrees(exec.agent, args, exec.signal)
    },
  }))

  // Align pre-upgrade resumed sessions that previously changed `working_directory` back to `workspaceRoot`
  // before queued work is claimed, keeping relative paths consistent across tools and `prepare_worktree`.
  ctx.on('agent/created', async ({ agent, signal }) => {
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
    const current = ctx.workingDirectory.get(agent.session)
    if (samePath(current, policy.workspaceRoot)) return undefined
    const abortSignal = signal ?? new AbortController().signal
    try {
      const workspaceRoot = ctx.fs.processPath(await ctx.fs.resolve(policy.workspaceRoot, { signal: abortSignal }))
      if (!samePath(current, workspaceRoot)) {
        await ctx.workingDirectory.set(agent, workspaceRoot, abortSignal)
      }
    } catch (err) {
      if (abortSignal.aborted) throw err
    }
    return undefined
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal } = payload
    if (ctx.tools.get('prepare_worktree', agent) !== undefined) {
      return await manager.withPinnedSession(agent.session, async () => {
        const notices = await manager.ensureRestored(agent, signal)
        const decision = await next()
        if (decision.kind === 'reject' || notices.length === 0) return decision
        return {
          ...decision,
          messages: [...decision.messages, pluginNote(notices.join('\n'))],
        }
      })
    }
    return await next()
  })

  const mutationActors = new WeakMap<object, { agent: Agent; signal: AbortSignal }>()

  const actorContextOf = (actor: object | undefined): { agent: Agent; signal: AbortSignal } | undefined => {
    if (!actor) return undefined
    const bound = mutationActors.get(actor)
    if (bound) return bound
    const candidate = actor as { agent?: Agent; signal?: AbortSignal }
    if (candidate.agent && candidate.signal) return { agent: candidate.agent, signal: candidate.signal }
    return undefined
  }

  const verifyTargets = async (agent: Agent, targetPaths: readonly string[], signal: AbortSignal) => {
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
    const workspaceRoot = ctx.fs.processPath(await ctx.fs.resolve(policy.workspaceRoot, { signal }))
    const ownedWorktrees = await manager.writableOwnedOf(agent, policy, signal)
    for (const targetPath of targetPaths) {
      const decision = checkWriteTarget({
        targetPath,
        workspaceRoot,
        ownedWorktrees,
      })
      if (!decision.allowed) return decision
    }
    return { allowed: true as const }
  }

  // Re-verify resolved target & worktree branch identity right after any per-call approval (`sandbox.resolvePolicy`)
  // settles and right before `ctx.fs` mutates disk, closing the user-approval pause window.
  const enforcePostApprovalIntent = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const bound = actorContextOf(actor)
    if (!bound) return
    const decision = await verifyTargets(bound.agent, [ctx.fs.processPath(target)], bound.signal)
    if (!decision.allowed) throw new Error(decision.reason)
  }

  ctx.on('fs/write-intent', async (target, actor, next) => {
    await enforcePostApprovalIntent(target, actor)
    return next()
  }, { prepend: true })

  ctx.on('fs/edit-intent', async (target, actor, next) => {
    await enforcePostApprovalIntent(target, actor)
    return next()
  }, { prepend: true })

  ctx.on('fs/delete-intent', async (target, actor, next) => {
    await enforcePostApprovalIntent(target, actor)
    return next()
  }, { prepend: true })

  // Registered without `prepend: true` so viva-routing's main-session policy guard runs first.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (!agent) return next()

    if (exec.name === 'working_directory') {
      const raw = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments as Record<string, unknown> : {}
      if (typeof raw.cd === 'string' && raw.cd.trim().length > 0) {
        return {
          kind: 'deny',
          reason: '会话工作目录固定保留在顶层工作区，禁止通过 working_directory 切换目录；请直接传入文件相对/绝对路径，或在 bash / pwsh 工具中使用 workdir 参数。',
        }
      }
      return next()
    }

    if (!MUTATION_TOOLS.has(exec.name)) return next()

    mutationActors.set(exec, { agent, signal: exec.signal })

    const rawPaths = extractMutationPaths(exec.name, exec.arguments)
    if (rawPaths.length === 0) return next()

    const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
    const targetPaths: string[] = []
    for (const rawPath of rawPaths) {
      const resolved = await ctx.fs.resolve(rawPath, { cwd, signal: exec.signal })
      targetPaths.push(ctx.fs.processPath(resolved))
    }
    const decision = await verifyTargets(agent, targetPaths, exec.signal)
    if (!decision.allowed) {
      return { kind: 'deny', reason: decision.reason }
    }
    return next()
  })
}
