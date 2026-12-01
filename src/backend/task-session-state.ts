import type { Step, ToolStepWindow } from '../../plugins/trace/lib/steps.ts'
import type { TaskStatus } from '../shared/ipc-results.ts'

export type TaskStepQueryOptions = { limit?: number, beforeSeq?: number, startedAt?: number }
export type TaskStepSource = readonly Step[] | ToolStepWindow

/**
 * Compact, bounded session-state projection for a background task session (`taskId === sessionId`),
 * folded from TaskRegistry's live standing and `trace.db`'s persisted steps without exposing raw
 * large tool payloads (full file reads, write bodies, or unbounded command stdout) to the main agent.
 */
export const DEFAULT_STATE_STEPS = 20
export const MAX_STATE_STEPS = 50

const MAX_SUMMARY_CHARS = 160
const MAX_ERROR_CHARS = 240
const MAX_DRAFT_CHARS = 600
const MAX_PATH_CHARS = 240
const MAX_TODOS = 30
const MAX_WORKTREES = 10
const MAX_FILES = 50
const MAX_SESSION_STATE_JSON_CHARS = 38_000
const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm
const PARTIAL_MOVE_DEST = /^  destination (.+) was written; source .+ remains$/

export type ProjectedStepStatus = 'completed' | 'failed' | 'in_progress' | 'stopped' | 'interrupted'

export interface SessionTodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface SessionWorktree {
  worktreePath: string
  branch: string
  repo?: string
}

export interface SessionStepSummary {
  seq: number
  at: number
  tool: string
  summary: string
  status: ProjectedStepStatus
  error?: string
}

export interface TaskSessionState {
  observedAt: number
  session: {
    sessionId: string
    title: string
    status: TaskStatus
    cwd?: string
    waitingFor: 'permission' | 'answer' | null
    startedAt: number
    endedAt: number | null
  }
  checkpoint: {
    activeAction: string | null
    interruptedStep?: { seq: number, tool: string, summary: string, status: 'stopped' | 'interrupted' }
    draftPreview?: string
  }
  todos?: SessionTodoItem[]
  worktrees?: SessionWorktree[]
  modifiedFiles?: string[]
  steps: {
    totalSteps: number
    nextBeforeSeq: number | null
    items: SessionStepSummary[]
  }
}

type ToolStep = Extract<Step, { kind: 'tool' }>

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function clip(value: unknown, max: number): string {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function patchPaths(input: unknown): string[] {
  if (typeof input !== 'string' || !input) return []
  const paths: string[] = []
  for (const match of input.matchAll(PATCH_FILE_LINE)) {
    const file = match[1]?.trim()
    if (file) paths.push(file)
  }
  return paths
}

function committedPatchPaths(rendered: string): string[] {
  const paths: string[] = []
  let inCompleted = true
  for (const line of rendered.split('\n')) {
    if (line === 'Failed:' || line === 'Outcome unknown:' || line === 'Not executed:') {
      inCompleted = false
      continue
    }
    if (inCompleted && (line.startsWith('A ') || line.startsWith('M ') || line.startsWith('D '))) {
      const file = line.slice(2).trim()
      if (file) paths.push(file)
    } else if (!inCompleted) {
      const moved = PARTIAL_MOVE_DEST.exec(line)?.[1]?.trim()
      if (moved) paths.push(moved)
    }
  }
  return paths
}

function mutatedPaths(step: ToolStep): string[] {
  const args = recordOf(step.args)
  if (step.name === 'write' || step.name === 'edit') {
    return typeof args.file_path === 'string' && args.file_path.trim() ? [args.file_path.trim()] : []
  }
  if (step.name === 'str_replace_editor' && args.command !== 'view') {
    return typeof args.path === 'string' && args.path.trim() ? [args.path.trim()] : []
  }
  if (step.name === 'apply_patch') {
    const rendered = contentText(step.result)
    if (rendered) return committedPatchPaths(rendered)
    return patchPaths(args.input)
  }
  return []
}

function contentText(result: ToolStep['result']): string {
  const content = result?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean)
      .join(' ')
  }
  return ''
}

function safeStepError(step: ToolStep): string {
  const err = step.result?.error
  if (typeof err === 'string' && err.trim()) return clip(err, MAX_ERROR_CHARS)
  if (err && typeof err === 'object') {
    const rec = err as { reason?: unknown, message?: unknown, code?: unknown }
    if (typeof rec.reason === 'string' && rec.reason.trim()) return clip(rec.reason, MAX_ERROR_CHARS)
    if (typeof rec.message === 'string' && rec.message.trim()) return clip(rec.message, MAX_ERROR_CHARS)
    if (step.name !== 'read' && step.name !== 'read_image') {
      const text = clip(contentText(step.result), MAX_ERROR_CHARS)
      if (text) return text
    }
    if (typeof rec.code === 'string' || typeof rec.code === 'number') return clip(rec.code, 64)
  }
  if (step.name === 'read' || step.name === 'read_image') return ''
  return clip(contentText(step.result), MAX_ERROR_CHARS)
}

function parseTodos(raw: unknown): SessionTodoItem[] | null {
  if (!Array.isArray(raw)) return null
  const items: SessionTodoItem[] = []
  for (const entry of raw) {
    const item = recordOf(entry)
    const status = item.status
    const content = clip(item.content, MAX_SUMMARY_CHARS)
    if (content && (status === 'pending' || status === 'in_progress' || status === 'completed')) {
      items.push({ content, status })
      if (items.length >= MAX_TODOS) break
    }
  }
  return items
}

function parseWorktree(step: ToolStep): SessionWorktree | null {
  if (step.name !== 'prepare_worktree' || step.status !== 'completed') return null
  try {
    const parsed = recordOf(JSON.parse(contentText(step.result)))
    const worktreePath = typeof parsed.worktreePath === 'string' ? clip(parsed.worktreePath, MAX_PATH_CHARS) : ''
    const branch = typeof parsed.branch === 'string' ? clip(parsed.branch, MAX_PATH_CHARS) : ''
    if (!worktreePath || !branch) return null
    const repoArg = recordOf(step.args).repo
    const repo = typeof repoArg === 'string' && repoArg.trim() ? clip(repoArg, MAX_PATH_CHARS) : undefined
    return { worktreePath, branch, ...(repo ? { repo } : {}) }
  } catch {
    return null
  }
}

export function summarizeToolStep(step: ToolStep): string {
  const args = recordOf(step.args)
  switch (step.name) {
    case 'read':
    case 'read_image':
    case 'write':
    case 'edit':
      return clip(args.file_path ?? args.path ?? step.name, MAX_SUMMARY_CHARS)
    case 'str_replace_editor':
      return clip([args.command, args.path].filter(Boolean).join(' ') || step.name, MAX_SUMMARY_CHARS)
    case 'apply_patch': {
      const rendered = contentText(step.result)
      const files = rendered ? committedPatchPaths(rendered) : patchPaths(args.input)
      return files.length ? clip(files.join(', '), MAX_SUMMARY_CHARS) : (rendered ? clip(rendered.split('\n')[0], MAX_SUMMARY_CHARS) : 'apply_patch')
    }
    case 'bash':
    case 'pwsh': {
      const desc = clip(args.description, 70)
      const cmd = clip(args.command, 90)
      return clip(desc && cmd ? `${desc} (${cmd})` : (desc || cmd || step.name), MAX_SUMMARY_CHARS)
    }
    case 'glob':
    case 'grep':
      return clip([args.pattern, args.path].filter(Boolean).join(' @ ') || step.name, MAX_SUMMARY_CHARS)
    case 'web_search': {
      const queries = Array.isArray(args.queries) ? args.queries.filter(Boolean).join(' / ') : args.query
      return clip(queries || step.name, MAX_SUMMARY_CHARS)
    }
    case 'web_fetch':
      return clip(args.url ?? step.name, MAX_SUMMARY_CHARS)
    case 'prepare_worktree': {
      const wt = parseWorktree(step)
      if (wt) return clip(`${wt.branch} -> ${wt.worktreePath}`, MAX_SUMMARY_CHARS)
      return clip(args.repo ?? args.name ?? step.name, MAX_SUMMARY_CHARS)
    }
    case 'todo_write': {
      const todos = parseTodos(args.todos) ?? []
      const done = todos.filter(item => item.status === 'completed').length
      const active = todos.find(item => item.status === 'in_progress')?.content
      return clip(`${done}/${todos.length} completed${active ? ` · ${active}` : ''}`, MAX_SUMMARY_CHARS)
    }
    case 'subagent':
    case 'subagent_fork':
      return clip(args.description ?? args.prompt ?? step.name, MAX_SUMMARY_CHARS)
    default: {
      const pairs = Object.entries(args)
        .filter(([key, val]) => val !== undefined && val !== null && key !== 'content' && key !== 'new_str' && key !== 'old_str' && key !== 'new_string' && key !== 'old_string')
        .slice(0, 3)
        .map(([key, val]) => `${key}=${typeof val === 'string' ? clip(val, 40) : clip(JSON.stringify(val), 40)}`)
      return clip(pairs.length ? pairs.join(', ') : step.name, MAX_SUMMARY_CHARS)
    }
  }
}

function abortCode(step: ToolStep): string {
  const err = recordOf(step.result?.error)
  if (typeof err.code === 'string') return err.code
  const info = recordOf(err.info)
  return typeof info.code === 'string' ? info.code : ''
}

function stepStatus(step: ToolStep, taskStatus: TaskStatus, startedAt: number): ProjectedStepStatus {
  if (step.status === 'completed') return 'completed'
  if (step.status === 'failed') {
    const code = abortCode(step)
    if (code === 'ABORTED' || code === 'APPROVAL_CANCELLED' || code === 'ABORTED_BEFORE_DISPATCH') {
      return taskStatus === 'stopped' && step.at >= startedAt ? 'stopped' : 'interrupted'
    }
    return 'failed'
  }
  if ((taskStatus === 'running' || taskStatus === 'waiting') && step.at >= startedAt) return 'in_progress'
  return taskStatus === 'stopped' && step.at >= startedAt ? 'stopped' : 'interrupted'
}

const isStepWindow = (input: TaskStepSource): input is ToolStepWindow => !Array.isArray(input)

function projectStep(step: ToolStep, taskStatus: TaskStatus, startedAt: number): SessionStepSummary {
  const status = stepStatus(step, taskStatus, startedAt)
  const error = status === 'failed' ? safeStepError(step) : ''
  return {
    seq: step.seq,
    at: step.at,
    tool: clip(step.name, 120),
    summary: summarizeToolStep(step),
    status,
    ...(error ? { error } : {}),
  }
}

export function projectTaskSessionState({
  task,
  steps,
  draft = '',
  pendingPermission = null,
  limit = DEFAULT_STATE_STEPS,
  beforeSeq,
  observedAt,
}: {
  task: {
    taskId: string
    title: string
    status: TaskStatus
    cwd?: string
    waitingFor: 'permission' | 'answer' | null
    currentAction: string | null
    startedAt: number
    endedAt: number | null
  }
  steps: TaskStepSource
  draft?: string
  pendingPermission?: string | null
  limit?: number
  beforeSeq?: number
  observedAt: number
}): TaskSessionState {
  const live = task.status === 'running' || task.status === 'waiting'
  const cappedLimit = Math.min(Math.max(1, limit), MAX_STATE_STEPS)

  let stateSteps: ToolStep[]
  let pageSteps: ToolStep[]
  let totalSteps: number
  let hasEarlier: boolean
  if (isStepWindow(steps)) {
    stateSteps = steps.stateSteps.filter((step): step is ToolStep => step.kind === 'tool')
    const rawPage = steps.pageSteps.filter((step): step is ToolStep => step.kind === 'tool')
    pageSteps = rawPage.slice(-cappedLimit)
    totalSteps = steps.totalSteps
    hasEarlier = steps.hasEarlier || rawPage.length > pageSteps.length
  } else {
    const allTools = steps.filter((step): step is ToolStep => step.kind === 'tool')
    stateSteps = allTools
    const eligible = beforeSeq !== undefined ? allTools.filter(step => step.seq < beforeSeq) : allTools
    pageSteps = eligible.slice(-cappedLimit)
    totalSteps = allTools.length
    hasEarlier = eligible.length > pageSteps.length
  }

  let todos: SessionTodoItem[] | undefined
  let hasTodos = false
  const worktreeMap = new Map<string, SessionWorktree>()
  const modifiedSet = new Set<string>()
  let lastUnsettled: ToolStep | undefined

  for (const step of stateSteps) {
    if (step.name === 'todo_write' && step.status === 'completed') {
      const parsed = parseTodos(recordOf(step.args).todos)
      if (parsed !== null) {
        todos = parsed
        hasTodos = true
      }
    }
    const wt = parseWorktree(step)
    if (wt) {
      worktreeMap.delete(wt.worktreePath)
      worktreeMap.set(wt.worktreePath, wt)
      if (worktreeMap.size > MAX_WORKTREES) {
        const oldest = worktreeMap.keys().next().value
        if (oldest !== undefined) worktreeMap.delete(oldest)
      }
    }
    if (step.status === 'completed') {
      for (const file of mutatedPaths(step)) {
        const clipped = clip(file, MAX_PATH_CHARS)
        modifiedSet.delete(clipped)
        modifiedSet.add(clipped)
        if (modifiedSet.size > MAX_FILES) {
          const oldest = modifiedSet.keys().next().value
          if (oldest !== undefined) modifiedSet.delete(oldest)
        }
      }
    }
    if (!live && task.status !== 'done' && step.at >= task.startedAt) {
      const code = step.status === 'failed' ? abortCode(step) : ''
      if (code !== 'ABORTED_BEFORE_DISPATCH') {
        const status = stepStatus(step, task.status, task.startedAt)
        if (status === 'interrupted' || status === 'stopped') lastUnsettled = step
      }
    }
  }

  const interruptedCandidate = lastUnsettled
    ? projectStep(lastUnsettled, task.status, task.startedAt)
    : undefined

  let trimmedDraft = task.status !== 'done' && draft.trim()
    ? (draft.length > MAX_DRAFT_CHARS ? `…${draft.slice(-MAX_DRAFT_CHARS).trim()}` : draft.trim())
    : undefined

  let items = pageSteps.map(step => projectStep(step, task.status, task.startedAt))
  let nextBeforeSeq = hasEarlier && items.length > 0 ? items[0]!.seq : null
  let modifiedFiles = modifiedSet.size ? [...modifiedSet] : undefined

  const rawActiveAction = !live
    ? null
    : task.waitingFor === 'permission'
      ? (pendingPermission ?? task.currentAction ?? null)
      : (task.currentAction ?? pendingPermission ?? null)
  const activeAction = rawActiveAction ? clip(rawActiveAction, MAX_ERROR_CHARS) : null

  const buildResult = (): TaskSessionState => ({
    observedAt,
    session: {
      sessionId: task.taskId,
      title: clip(task.title, 200),
      status: task.status,
      ...(task.cwd ? { cwd: clip(task.cwd, MAX_PATH_CHARS) } : {}),
      waitingFor: task.waitingFor,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
    },
    checkpoint: {
      activeAction,
      ...(interruptedCandidate
        ? {
            interruptedStep: {
              seq: interruptedCandidate.seq,
              tool: interruptedCandidate.tool,
              summary: interruptedCandidate.summary,
              status: interruptedCandidate.status as 'stopped' | 'interrupted',
            },
          }
        : {}),
      ...(trimmedDraft ? { draftPreview: trimmedDraft } : {}),
    },
    ...(hasTodos && todos ? { todos } : {}),
    ...(worktreeMap.size ? { worktrees: [...worktreeMap.values()] } : {}),
    ...(modifiedFiles?.length ? { modifiedFiles } : {}),
    steps: {
      totalSteps,
      nextBeforeSeq,
      items,
    },
  })

  let result = buildResult()
  if (JSON.stringify(result).length > MAX_SESSION_STATE_JSON_CHARS && modifiedFiles && modifiedFiles.length > 15) {
    modifiedFiles = modifiedFiles.slice(-15)
    result = buildResult()
  }
  while (items.length > 1 && JSON.stringify(result).length > MAX_SESSION_STATE_JSON_CHARS) {
    items = items.slice(Math.ceil(items.length / 2))
    hasEarlier = true
    nextBeforeSeq = items[0]!.seq
    result = buildResult()
  }
  if (JSON.stringify(result).length > MAX_SESSION_STATE_JSON_CHARS) {
    if (modifiedFiles && modifiedFiles.length > 5) modifiedFiles = modifiedFiles.slice(-5)
    if (todos && todos.length > 5) todos = todos.slice(0, 5)
    while (worktreeMap.size > 2) worktreeMap.delete(worktreeMap.keys().next().value!)
    trimmedDraft = undefined
    result = buildResult()
  }
  return result
}
