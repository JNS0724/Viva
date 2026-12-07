/**
 * Shared lifecycle rules, short-ID disambiguation, quote verification, and `<work-list>`
 * rendering for background tasks across backend, routing plugin, and renderer.
 */

export type TaskStage = 'active' | 'cooling' | 'archived'
export type ExplicitTaskStage = 'cooling' | 'archived'

export interface TaskWorktreeRef {
  readonly worktreePath: string
  readonly branch: string
  readonly repo?: string
}

export interface TaskLifecycleFields {
  readonly status?: string
  readonly startedAt?: number
  readonly endedAt?: number | null
  readonly updatedAt?: number
  readonly lastTouchAt?: number
  readonly explicitStage?: ExplicitTaskStage
  readonly stageAt?: number
  readonly hasFileWrites?: boolean
  readonly worktrees?: readonly TaskWorktreeRef[]
}

export interface WorkListEntry extends TaskLifecycleFields {
  readonly taskId: string
  readonly title: string
  readonly goal?: string
  readonly waitingFor?: 'permission' | 'answer' | null
  readonly sameCwd: boolean
}

export const COOL_AFTER_DAYS = 7
export const ZERO_ARTIFACT_COOL_AFTER_HOURS = 24
export const ARCHIVE_AFTER_DAYS = 14
export const COOL_AFTER_MS = COOL_AFTER_DAYS * 86_400_000
export const ZERO_ARTIFACT_COOL_AFTER_MS = ZERO_ARTIFACT_COOL_AFTER_HOURS * 3_600_000
export const ARCHIVE_AFTER_MS = ARCHIVE_AFTER_DAYS * 86_400_000

export const KEEP_ARCHIVED_ARTIFACTS = 500
export const KEEP_ZERO_ARTIFACT_ENDED = 30
export const WINDOW_ARCHIVED_LIMIT = 10

export const MAX_ACTIVE_SLOTS = 20
export const COOLING_FILL_SLOTS = 10
export const MAX_ZERO_ARTIFACT_COOLING = 2
export const MAX_WORK_LIST_CHARS = 3_200
export const ARCHIVED_PREVIEW_CHARS = 300
export const MIN_SHORT_TASK_ID_CHARS = 8

const LIVE_OR_INTERRUPTED = new Set(['running', 'waiting', 'interrupted'])

export function hasTaskArtifacts(task: Pick<TaskLifecycleFields, 'hasFileWrites' | 'worktrees'>): boolean {
  return Boolean(task.worktrees && task.worktrees.length > 0) || task.hasFileWrites === true
}

export function taskTouchAt(task: Pick<TaskLifecycleFields, 'lastTouchAt' | 'endedAt' | 'updatedAt' | 'startedAt'>): number {
  if (typeof task.lastTouchAt === 'number' && Number.isFinite(task.lastTouchAt)) return task.lastTouchAt
  if (typeof task.endedAt === 'number' && Number.isFinite(task.endedAt)) return task.endedAt
  if (typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt)) return task.updatedAt
  return typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) ? task.startedAt : 0
}

/**
 * Deterministic 3-stage lifecycle (`active -> cooling -> archived`):
 * - `running | waiting | interrupted` are always `active`.
 * - Explicit `archived` stays `archived` until messaged again.
 * - Explicit `cooling` stays `cooling` for 14 days from `stageAt`, then becomes `archived`.
 * - Zero-artifact `done` tasks (read-only research, analysis, Q&A) stay `active` for 24 hours
 *   from `touchAt` (or on a delayed immediate report turn when `justReported === true`), then
 *   enter `cooling` for 14 days and expire out of storage after that.
 * - Artifact-bearing ended tasks and `stopped | error` tasks stay `active` for 7 days from
 *   `touchAt`, `cooling` for the next 14 days, then `archived`.
 */
export function effectiveTaskStage(task: TaskLifecycleFields, now: number, justReported = false): TaskStage {
  const status = task.status ?? 'done'
  if (LIVE_OR_INTERRUPTED.has(status)) return 'active'
  if (task.explicitStage === 'archived') return 'archived'

  const touchAt = taskTouchAt(task)
  if (task.explicitStage === 'cooling') {
    const cooledAt = typeof task.stageAt === 'number' && Number.isFinite(task.stageAt) ? task.stageAt : touchAt
    return Math.max(0, now - cooledAt) >= ARCHIVE_AFTER_MS ? 'archived' : 'cooling'
  }

  const idleMs = Math.max(0, now - touchAt)
  const artifacts = hasTaskArtifacts(task)
  if (status === 'done' && !artifacts) {
    if (justReported || idleMs < ZERO_ARTIFACT_COOL_AFTER_MS) return 'active'
    if (idleMs < ZERO_ARTIFACT_COOL_AFTER_MS + ARCHIVE_AFTER_MS) return 'cooling'
    return 'archived'
  }

  if (idleMs < COOL_AFTER_MS) return 'active'
  if (idleMs < COOL_AFTER_MS + ARCHIVE_AFTER_MS) return 'cooling'
  return 'archived'
}

/**
 * Assigns a deterministic unique prefix (`>= 8` chars, or the full ID when shorter) for each task ID.
 */
export function assignShortTaskIds(taskIds: readonly string[]): Map<string, string> {
  const unique = [...new Set(taskIds.filter(Boolean))]
  const lowerById = new Map(unique.map(id => [id, id.toLowerCase()]))
  const result = new Map<string, string>()

  for (const id of unique) {
    if (id.length <= MIN_SHORT_TASK_ID_CHARS) {
      result.set(id, id)
      continue
    }
    const lower = lowerById.get(id)!
    let len = MIN_SHORT_TASK_ID_CHARS
    while (len < id.length) {
      const prefix = lower.slice(0, len)
      const collides = unique.some(other => other !== id && lowerById.get(other)!.startsWith(prefix))
      if (!collides) break
      len += 1
    }
    result.set(id, id.slice(0, len))
  }
  return result
}

export type ResolvedTaskId =
  | { readonly ok: true, readonly taskId: string }
  | { readonly ok: false, readonly reason: 'not_found' | 'ambiguous' }

/**
 * Resolves either an exact taskId or a `>= 8`-char short-ID prefix back to the canonical taskId.
 */
export function resolveTaskIdPrefix(idOrPrefix: string, knownIds: Iterable<string>): ResolvedTaskId {
  const needle = idOrPrefix.trim()
  if (!needle) return { ok: false, reason: 'not_found' }
  const all = [...knownIds]
  for (const id of all) {
    if (id === needle) return { ok: true, taskId: id }
  }
  if (needle.length < MIN_SHORT_TASK_ID_CHARS) return { ok: false, reason: 'not_found' }
  const lower = needle.toLowerCase()
  const matches = all.filter(id => id.toLowerCase().startsWith(lower))
  if (matches.length === 1) return { ok: true, taskId: matches[0]! }
  if (matches.length > 1) return { ok: false, reason: 'ambiguous' }
  return { ok: false, reason: 'not_found' }
}

/**
 * Verifies that `quote` is an exact literal substring of `userRawText`
 * (requiring at least 2 non-whitespace characters, with zero trimming, punctuation stripping, or case folding).
 */
export function verifyTriageQuote(userRawText: string, quote: string): boolean {
  if (typeof userRawText !== 'string' || typeof quote !== 'string') return false
  if (quote.trim().length < 2) return false
  return userRawText.includes(quote)
}

function singleLine(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function formatAge(ageMs: number): string {
  const clamped = Math.max(0, ageMs)
  if (clamped < 60_000) return '刚刚'
  const minutes = Math.floor(clamped / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d`
}

function statusBadge(entry: WorkListEntry, justReported: boolean): string {
  switch (entry.status) {
    case 'waiting':
      return entry.waitingFor === 'permission' ? '｜等授权' : '｜等回答'
    case 'running':
      return '｜运行中'
    case 'interrupted':
      return '｜已中断'
    case 'stopped':
      return '｜已停止'
    case 'error':
      return '｜出错'
    case 'done':
      return justReported ? '｜刚汇报' : ''
    default:
      return ''
  }
}

function livePriority(status: string | undefined): number {
  if (status === 'waiting') return 0
  if (status === 'running') return 1
  if (status === 'interrupted') return 2
  return 3
}

/**
 * Formats an item line while keeping `title` and `goal` 100% unshortened (deduping when equal).
 */
function formatWorkItemLine(entry: WorkListEntry, shortId: string, now: number, justReported: boolean): string {
  const title = singleLine(entry.title)
  const goal = entry.goal ? singleLine(entry.goal) : ''
  const heading = goal && goal !== title ? `${title} — 目标：${goal}` : title
  const age = formatAge(now - taskTouchAt(entry))
  const badge = statusBadge(entry, justReported)
  return `- [${shortId}] ${heading} (${age}${badge})`
}

export function renderWorkList(
  entries: readonly WorkListEntry[],
  {
    now,
    justReportedIds = new Set<string>(),
  }: {
    readonly now: number
    readonly justReportedIds?: ReadonlySet<string>
  },
): string {
  const shortIds = assignShortTaskIds(entries.map(item => item.taskId))

  let otherCwdActiveCount = 0
  const pinnedActive: WorkListEntry[] = []
  const endedActive: WorkListEntry[] = []
  const artifactCooling: WorkListEntry[] = []
  const zeroArtifactCooling: WorkListEntry[] = []

  for (const entry of entries) {
    const justReported = justReportedIds.has(entry.taskId)
    const stage = effectiveTaskStage(entry, now, justReported)
    if (!entry.sameCwd) {
      if (stage === 'active') otherCwdActiveCount += 1
      continue
    }
    if (stage === 'archived') continue
    if (stage === 'active') {
      if (LIVE_OR_INTERRUPTED.has(entry.status ?? '')) pinnedActive.push(entry)
      else endedActive.push(entry)
    } else if (hasTaskArtifacts(entry)) {
      artifactCooling.push(entry)
    } else {
      zeroArtifactCooling.push(entry)
    }
  }

  if (
    pinnedActive.length === 0
    && endedActive.length === 0
    && artifactCooling.length === 0
    && zeroArtifactCooling.length === 0
    && otherCwdActiveCount === 0
  ) {
    return ''
  }

  pinnedActive.sort((a, b) =>
    livePriority(a.status) - livePriority(b.status)
    || taskTouchAt(b) - taskTouchAt(a)
    || a.taskId.localeCompare(b.taskId))

  endedActive.sort((a, b) => {
    const aJust = justReportedIds.has(a.taskId) ? 1 : 0
    const bJust = justReportedIds.has(b.taskId) ? 1 : 0
    return bJust - aJust || taskTouchAt(b) - taskTouchAt(a) || a.taskId.localeCompare(b.taskId)
  })

  artifactCooling.sort((a, b) => taskTouchAt(b) - taskTouchAt(a) || a.taskId.localeCompare(b.taskId))
  zeroArtifactCooling.sort((a, b) => taskTouchAt(b) - taskTouchAt(a) || a.taskId.localeCompare(b.taskId))

  const totalActive = pinnedActive.length + endedActive.length
  const totalArtifactCooling = artifactCooling.length

  const activePool = [...pinnedActive, ...endedActive].slice(0, MAX_ACTIVE_SLOTS)

  const coolingBudget = totalActive < COOLING_FILL_SLOTS ? COOLING_FILL_SLOTS - totalActive : 0
  const coolingPool: Array<{ entry: WorkListEntry, isArtifact: boolean }> = []
  if (coolingBudget > 0) {
    for (const entry of artifactCooling) {
      if (coolingPool.length >= coolingBudget) break
      coolingPool.push({ entry, isArtifact: true })
    }
    let zeroAdded = 0
    for (const entry of zeroArtifactCooling) {
      if (coolingPool.length >= coolingBudget || zeroAdded >= MAX_ZERO_ARTIFACT_COOLING) break
      coolingPool.push({ entry, isArtifact: false })
      zeroAdded += 1
    }
  }

  // Reserve room for XML tags, section headings, and any overflow/other-cwd footer.
  const RESERVED_FRAME_CHARS = 240
  const itemBudget = MAX_WORK_LIST_CHARS - RESERVED_FRAME_CHARS

  const shownActiveLines: string[] = []
  let usedChars = 0
  for (const entry of activePool) {
    const line = formatWorkItemLine(entry, shortIds.get(entry.taskId) ?? entry.taskId, now, justReportedIds.has(entry.taskId))
    if (usedChars + line.length + 1 > itemBudget) break
    shownActiveLines.push(line)
    usedChars += line.length + 1
  }

  const unshownActive = totalActive - shownActiveLines.length
  const shownCoolingLines: string[] = []
  let shownArtifactCoolingCount = 0

  if (unshownActive === 0) {
    for (const candidate of coolingPool) {
      const line = formatWorkItemLine(
        candidate.entry,
        shortIds.get(candidate.entry.taskId) ?? candidate.entry.taskId,
        now,
        justReportedIds.has(candidate.entry.taskId),
      )
      if (usedChars + line.length + 1 > itemBudget) break
      shownCoolingLines.push(line)
      usedChars += line.length + 1
      if (candidate.isArtifact) shownArtifactCoolingCount += 1
    }
  }

  const unshownArtifactCooling = totalArtifactCooling - shownArtifactCoolingCount

  const sections: string[] = ['<work-list>']
  if (shownActiveLines.length > 0) {
    sections.push('活跃任务（当前目录）：', ...shownActiveLines)
  }
  if (shownCoolingLines.length > 0) {
    sections.push('近期冷却（当前目录）：', ...shownCoolingLines)
  }
  if (unshownActive > 0) {
    const coolingNote = unshownArtifactCooling > 0 ? `（另有 ${unshownArtifactCooling} 项已冷却任务）` : ''
    sections.push(`注意：当前目录另有 ${unshownActive} 项活跃任务未展开${coolingNote}；delegate 新建任务前请先调 list_background_tasks(query="关键词") 确认是否已有同目标任务。`)
  } else if (unshownArtifactCooling > 0) {
    sections.push(`另有 ${unshownArtifactCooling} 项已冷却任务未列出；若用户是在延续之前的某项工作，请先调 list_background_tasks(query="关键词") 查找并优先复用。`)
  }
  if (otherCwdActiveCount > 0) {
    sections.push(`其他目录另有 ${otherCwdActiveCount} 项活跃任务（需要时调 list_background_tasks 查看）。`)
  }
  sections.push('</work-list>')
  return sections.join('\n')
}
