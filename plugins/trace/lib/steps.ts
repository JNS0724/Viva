/**
 * What a turn did, as the steps the app's 过程 tab shows: thoughts, and tool calls with their outcome.
 * Built from dsh session events (`{ type, seq, time, data }`, the same shape dsh logs), so the plugin can
 * record them live and the app can still read sessions from before the plugin existed. Pure.
 */
const MAX_TEXT_CHARS = 4000

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

function parsedArguments(raw: unknown): Record<string, unknown> {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

const reasoningOf = (message: { content?: Array<{ type: string, text?: string }> } | undefined) => (message?.content ?? [])
  .filter((part) => part.type === 'reasoning').map((part) => part.text ?? '').join('')

type ThoughtStep = { seq: number, at: number, kind: 'thought', text: string }
type ToolResult = { content?: unknown, error?: unknown, meta?: unknown }
type ToolStep = { seq: number, at: number, kind: 'tool', callId: string, name: string, args: object, status: string, result?: ToolResult }
export type Step = ThoughtStep | ToolStep
export interface ToolStepWindow {
  pageSteps: readonly Step[]
  totalSteps: number
  hasEarlier: boolean
  stateSteps: readonly Step[]
}

const PATCH_HEADER_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm
const PARTIAL_MOVE_DEST = /^  destination (.+) was written; source .+ remains$/

export function parsePatchTargets(input: unknown): string[] {
  if (typeof input !== 'string' || !input) return []
  const paths: string[] = []
  for (const match of input.matchAll(PATCH_HEADER_LINE)) {
    const file = match[1]?.trim()
    if (file) paths.push(file)
  }
  return paths
}

/**
 * Extracts committed file paths from `@deepseek-ai/dsh-tool-fs` `apply_patch` output:
 * completed `A/M/D` lines, partial-move written destinations, and committed diff paths in `meta.diffs`
 * (which carry deleted move sources with exact resolved display paths while excluding skipped/failed ops).
 */
export function extractCommittedPatchFiles(rendered: string, resultMeta?: unknown): string[] {
  const seen = new Set<string>()
  const push = (file: string) => {
    const trimmed = file.trim()
    if (!trimmed) return
    seen.delete(trimmed)
    seen.add(trimmed)
  }

  if (resultMeta && typeof resultMeta === 'object' && !Array.isArray(resultMeta)) {
    const diffs = (resultMeta as { diffs?: unknown }).diffs
    if (Array.isArray(diffs)) {
      for (const diff of diffs) {
        if (diff && typeof diff === 'object' && typeof (diff as { path?: unknown }).path === 'string') {
          push((diff as { path: string }).path)
        }
      }
    }
  }

  let inCompleted = true
  for (const line of rendered.split('\n')) {
    if (line === 'Failed:' || line === 'Outcome unknown:' || line === 'Not executed:') {
      inCompleted = false
      continue
    }
    if (inCompleted && (line.startsWith('A ') || line.startsWith('M ') || line.startsWith('D '))) {
      push(line.slice(2))
    } else if (!inCompleted) {
      const moved = PARTIAL_MOVE_DEST.exec(line)?.[1]
      if (moved) push(moved)
    }
  }

  return [...seen]
}

/** @param events oldest first */
export function stepsFrom(events: Array<{ type: string, seq: number, time: number, data: any, surfaceOp?: unknown }>): Step[] {
  const steps: Step[] = []
  const toolAt = new Map<unknown, number>()
  for (const { type, seq, time, data, surfaceOp } of events) {
    if (!data || (surfaceOp !== undefined && surfaceOp !== 'append')) continue
    if (type === 'assistant/message') {
      const text = reasoningOf(data.message)
      if (text) steps.push({ seq, at: time, kind: 'thought', text: clip(text, MAX_TEXT_CHARS) })
    } else if (type === 'tool/call' && data.callId) {
      toolAt.set(data.callId, steps.length)
      steps.push({ seq, at: time, kind: 'tool', callId: String(data.callId), name: String(data.name ?? ''), args: parsedArguments(data.arguments), status: 'in_progress' })
    } else if (type === 'tool/result') {
      const index = toolAt.get(data.message?.toolCallId)
      if (index !== undefined) steps[index] = { ...(steps[index] as ToolStep), status: data.message.isError ? 'failed' : 'completed',
        result: { content: data.message.content, error: data.error, meta: data.meta } }
    }
  }
  return steps
}
