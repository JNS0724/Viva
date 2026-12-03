import { t } from '../shared/i18n/translate.ts'
import type { TaskDispatchMeta } from './dsh-task-sessions.ts'
import { ended, updated, type Transcript } from './task-transcript.ts'

/**
 * One prompt run where nobody watches (a schedule's, system-design §12.2): in a fresh session of its own, at the level
 * the user picked, what it would ask refused since nobody is there (acp-bridge.ts startUnattendedTask); not one of
 * 后台's tasks. What it says is gathered here from dsh's
 * task events, which go nowhere else; its last answer is the result. The session is closed once it is over.
 */
export const RUN_TIMEOUT_MS = 10 * 60 * 1000

export type RunResult = (
  | { ok: true, text: string, model?: string }
  /** `unavailable`: dsh is not there now (not started, restarting); run it again once it is. */
  | { ok: false, problem: string, unavailable?: boolean, model?: string }
)

export interface UnattendedAgent {
  startUnattendedTask: (where: { cwd: string }) => Promise<{ ok: boolean, reason?: string, taskId?: string }>
  promptTask: (taskId: string, text: string, meta?: TaskDispatchMeta) => unknown
  closeTask: (taskId: string) => unknown
}

export interface TaskEvent { type: string, taskId: string, update?: unknown, stopReason?: unknown, message?: unknown, model?: unknown }

interface Running {
  cwd: string
  transcript: Transcript
  model: string | null
  onModel?: (model: string) => void
  finish: (result: RunResult) => void
}

const UNAVAILABLE = Object.freeze({ ok: false, problem: 'unavailable', unavailable: true } as const)

function extractModelFromEvent(event: TaskEvent): string | null {
  if (event.type === 'task_model' && typeof event.model === 'string' && event.model.trim()) {
    return event.model.trim().slice(0, 200)
  }
  if (event.type === 'task_update' && event.update && typeof event.update === 'object') {
    const update = event.update as { sessionUpdate?: unknown, call?: unknown }
    if (update.sessionUpdate === 'viva_model_call' && update.call && typeof update.call === 'object') {
      const model = (update.call as { model?: unknown }).model
      if (typeof model === 'string' && model.trim()) return model.trim().slice(0, 200)
    }
  }
  return null
}

/** The turn's last answer, when it ended as a turn should. */
function resultOf(transcript: Transcript, event: TaskEvent, model: string | null): RunResult {
  const withModel = model ? { model } : {}
  const last = ended(transcript, event.stopReason).at(-1)
  if (event.stopReason === 'end_turn' && last?.role === 'assistant' && last.text.trim()) {
    return { ok: true, text: last.text.trim(), ...withModel }
  }
  const problem = typeof event.message === 'string' && event.message ? event.message : last?.text ?? String(event.stopReason)
  return { ok: false, problem, ...withModel }
}

export function createUnattendedRuns({ agent, timeoutMs = RUN_TIMEOUT_MS, later = setTimeout, cancel = clearTimeout }: {
  /** The agent now; null while there is none. */
  agent: () => UnattendedAgent | null
  timeoutMs?: number
  later?: (run: () => void, ms: number) => unknown
  cancel?: (timer: never) => void
}) {
  let runs = new Map<string, Running>()
  let starting = 0

  /** Whether `taskId` is a run of these: its events are for `receive`, not for 后台. */
  const owns = (taskId: string): boolean => runs.has(taskId)
  const busy = (): boolean => starting > 0 || runs.size > 0
  const workspaceOf = (taskId: string): string | undefined => runs.get(taskId)?.cwd

  function receive(event: TaskEvent): void {
    const running = runs.get(event.taskId)
    if (!running) return
    const nextModel = extractModelFromEvent(event)
    const model = nextModel ?? running.model
    const modelChanged = Boolean(nextModel && nextModel !== running.model)
    if (event.type === 'task_model') {
      if (modelChanged) {
        runs = new Map([...runs, [event.taskId, { ...running, model }]])
        running.onModel?.(nextModel!)
      }
      return
    }
    if (event.type === 'task_update') {
      runs = new Map([...runs, [event.taskId, { ...running, model, transcript: updated(running.transcript, event.update) }]])
      if (modelChanged) running.onModel?.(nextModel!)
      return
    }
    if (event.type === 'task_end') running.finish(resultOf(running.transcript, event, model))
  }

  /** `prompt` run in `cwd`, which the caller has checked is there. */
  async function run(prompt: string, cwd: string, options?: { onModel?: (model: string) => void }): Promise<RunResult> {
    const now = agent()
    if (!now) return UNAVAILABLE
    starting += 1
    let started: Awaited<ReturnType<UnattendedAgent['startUnattendedTask']>>
    try {
      started = await now.startUnattendedTask({ cwd })
    } finally {
      starting -= 1
    }
    if (!started.ok || !started.taskId) return UNAVAILABLE
    const taskId = started.taskId
    const result = await new Promise<RunResult>((resolve) => {
      const finish = (value: RunResult) => {
        const current = runs.get(taskId)
        if (current?.finish !== finish) return
        cancel(timer as never)
        runs = new Map([...runs].filter(([id]) => id !== taskId))
        const enriched = current.model && !value.model ? { ...value, model: current.model } : value
        resolve(agent() === now ? enriched : UNAVAILABLE)
      }
      const timer = later(() => finish({ ok: false, problem: t('main.unattended-runs.timed.out') }), timeoutMs)
      runs = new Map([...runs, [taskId, { cwd, transcript: [], model: null, onModel: options?.onModel, finish }]])
      Promise.resolve(now.promptTask(taskId, prompt, { origin: 'unattended' })).catch((err: unknown) => finish({ ok: false, problem: err instanceof Error ? err.message : String(err) }))
    })
    Promise.resolve(now.closeTask(taskId)).catch(() => {})
    return result
  }

  /** dsh went: the runs underway end unfinished, to be run again once it is back. */
  function gone(): void {
    for (const running of [...runs.values()]) running.finish(UNAVAILABLE)
  }

  return { owns, busy, workspaceOf, receive, run, gone }
}

export type UnattendedRuns = ReturnType<typeof createUnattendedRuns>
