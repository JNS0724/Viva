import type { DshOperations } from './dsh-operations.ts'
import type { SteerResult } from '../shared/agent-info.ts'
import type { HostConfigOption, HostPromptBlock, HostWorktreeAdoptionGrant } from '../shared/dsh-host-protocol.ts'
import type { DispatchOrigin } from '../shared/request-routing/provenance.ts'
import { emitDiagnosticFailure, withOperation } from '../diagnostics/node/context.ts'
import { resumeReason } from './resume-failure.ts'

export type TaskDispatchMeta = {
  origin: DispatchOrigin
  conversationId?: string
  sourceId?: string
  threadId?: string
  hostDay?: string
}

export type TaskPromptImage = {
  readonly id?: string
  readonly path?: string
  readonly data?: string
  readonly mimeType: string
}

export interface DshTaskSessionConnection {
  setSessionConfigOption(params: { sessionId: string, configId: string, value: string | boolean }): Promise<{ configOptions: readonly HostConfigOption[] }>
  closeSession(params: { sessionId: string }): Promise<unknown>
}

type Choice = { id: string } & ({ type: 'select', currentValue: string } | { type: 'boolean', currentValue: boolean })
interface Attachment { attached: boolean, unattended: boolean, resumed: boolean, config: readonly Choice[] | null }
type Started = { ok: true, taskId: string } | { ok: false, reason: string }
type Acquired = { ok: true, taskId: string, attachment: Attachment } | { ok: false, reason: string }

const choices = (options: readonly HostConfigOption[] | null | undefined): readonly Choice[] | null => options?.map(option => option.type === 'boolean'
  ? { id: option.id, type: 'boolean', currentValue: option.currentValue }
  : { id: option.id, type: 'select', currentValue: option.currentValue }) ?? null
const resultOf = (result: Acquired): Started => result.ok ? { ok: true, taskId: result.taskId } : result

function imageToBlock(image: TaskPromptImage): HostPromptBlock {
  return {
    type: 'image',
    mimeType: image.mimeType,
    ...(image.path ? { path: image.path } : {}),
    ...(image.data ? { data: image.data } : {}),
  }
}

/** Native attachment/request identities only. TaskRuntime owns admission, application runs, status and storage. */
export function createDshTaskSessions({
  connection,
  acquire,
  foreground,
  canResume,
  prepareFresh,
  closeResources,
  operations,
  permissions,
  questions,
  steer,
  emit,
  describeError,
  describeUnattendedError = describeError,
  goneMessage,
  stoppedMessage,
  preparePrompt = async (_id, text) => text,
  selectTaskModel,
  canSeeImages = () => true,
  noImagesMessage = () => 'Images are not supported',
}: {
  preparePrompt?: (id: string, text: string, meta?: TaskDispatchMeta) => Promise<string>
  selectTaskModel?: (request: { sessionId: string, prompt: string, resumed: boolean, hasImages?: boolean }) => Promise<{ provider?: string, model?: string } | void>
  canSeeImages?: () => boolean
  noImagesMessage?: () => string
  connection: () => DshTaskSessionConnection
  acquire: {
    resume: (id: string, cwd: string) => Promise<{ configOptions?: readonly HostConfigOption[] }>
    fresh: (cwd: string, adoptWorktrees?: HostWorktreeAdoptionGrant) => Promise<{ sessionId: string, configOptions?: readonly HostConfigOption[] }>
  }
  foreground: () => { sessionId: string | null, cwd: string, config: readonly HostConfigOption[] | null }
  canResume: () => boolean
  prepareFresh: () => void
  closeResources?: (id: string) => Promise<void> | undefined
  operations: Pick<DshOperations, 'run' | 'cancelInTime' | 'count'> & Partial<Pick<DshOperations, 'cancelConfirmed' | 'has' | 'isStopUnconfirmed' | 'clearStopUnconfirmed'>>
  permissions: { pendingFor: (id: string) => readonly unknown[], waitingSessions: () => Set<string> }
  questions: { declineTask: (id: string) => void, pendingOf: (id: string) => readonly unknown[] }
  steer: (id: string, text: string, meta?: TaskDispatchMeta) => Promise<SteerResult>
  emit: (event: { type: string, [field: string]: unknown }) => void
  describeError: (error: unknown) => string
  describeUnattendedError?: (error: unknown) => string
  goneMessage: () => string
  stoppedMessage: () => string
}) {
  const sessions = new Map<string, Attachment>()
  const retiring = new Map<string, Promise<void>>()
  const preparingPrompts = new Map<string, { attachment: Attachment, cancelled: boolean, cancel: () => void }>()
  let acquiring = 0
  let disposed = false
  const current = (id: string, attachment: Attachment) => !disposed && sessions.get(id) === attachment
  const has = (id: string) => sessions.get(id)?.attached === true

  /** A reattachment of the same native id waits for the prior close, including permission cancellation. */
  function closeNative(id: string, before: () => Promise<void> = async () => {}): Promise<void> {
    const existing = retiring.get(id)
    if (existing) return existing
    const close = (async () => {
      try { await before() }
      catch (error) { emitDiagnosticFailure('task', error, { stage: 'draining', identities: { sessionId: id } }) }
      try { await withOperation('task', () => connection().closeSession({ sessionId: id }), { stage: 'closed', identities: { sessionId: id } }) }
      catch (error) { emitDiagnosticFailure('task', error, { stage: 'closed', identities: { sessionId: id } }) }
      await closeResources?.(id)
    })()
    retiring.set(id, close)
    void close.finally(() => { if (retiring.get(id) === close) retiring.delete(id) }).catch(() => {})
    return close
  }

  /** A stale request may release an unowned id, never an id now claimed by another request. */
  async function release(id: string, attachment: Attachment) {
    if (sessions.get(id) === attachment) sessions.delete(id)
    if (!sessions.has(id)) await closeNative(id)
  }

  async function resume({ taskId, cwd = foreground().cwd }: { taskId: string, cwd?: string }): Promise<Acquired> {
    if (disposed || !canResume()) return { ok: false, reason: 'unavailable' }
    const previous = sessions.get(taskId)
    const source = choices(foreground().config)
    const attachment: Attachment = { attached: previous?.attached ?? false, unattended: previous?.unattended ?? false, resumed: true, config: previous?.config ?? null }
    sessions.set(taskId, attachment)
    acquiring += 1
    try {
      await retiring.get(taskId)
      if (!current(taskId, attachment)) return { ok: false, reason: 'unavailable' }
      const response = await withOperation('task', () => acquire.resume(taskId, cwd), { stage: 'recovering', identities: { sessionId: taskId } })
      if (!current(taskId, attachment)) { await release(taskId, attachment); return { ok: false, reason: 'unavailable' } }
      attachment.config = choices(response.configOptions) ?? source
      attachment.attached = true
      return { ok: true, taskId, attachment }
    } catch (error) {
      if (current(taskId, attachment)) {
        if (previous?.attached) sessions.set(taskId, previous)
        else { sessions.delete(taskId); await closeNative(taskId) }
      }
      if (!disposed) emitDiagnosticFailure('task', error, { stage: 'recovering', identities: { sessionId: taskId } })
      return { ok: false, reason: resumeReason(error) === 'gone' ? 'missing' : 'unavailable' }
    } finally {
      acquiring -= 1
    }
  }

  async function matchConfig(id: string, attachment: Attachment, source: readonly Choice[] | null): Promise<boolean> {
    for (const option of source ?? []) {
      if (!current(id, attachment)) return false
      if (attachment.config?.find(item => item.id === option.id)?.currentValue === option.currentValue) continue
      const response = await connection().setSessionConfigOption({
        sessionId: id,
        configId: option.id,
        value: option.currentValue,
      })
      if (!current(id, attachment)) return false
      attachment.config = choices(response.configOptions) ?? attachment.config
    }
    return current(id, attachment)
  }

  /** A task's session, fresh (the agent hands it a brief), working where the conversation does unless told `cwd`. */
  async function start({ cwd, adoptWorktrees }: { cwd?: string, adoptWorktrees?: HostWorktreeAdoptionGrant } = {}): Promise<Acquired> {
    const origin = foreground()
    const source = choices(origin.config)
    if (disposed || !origin.sessionId) return { ok: false, reason: 'missing' }
    let acquired: { id: string, attachment: Attachment } | null = null
    acquiring += 1
    try {
      const response = await withOperation('task', () => acquire.fresh(cwd ?? origin.cwd, adoptWorktrees), { stage: 'connecting' })
      const attachment: Attachment = { attached: true, unattended: false, resumed: false, config: choices(response.configOptions) ?? [] }
      acquired = { id: response.sessionId, attachment }
      if (disposed) { await release(acquired.id, attachment); return { ok: false, reason: 'unavailable' } }
      prepareFresh()
      sessions.set(acquired.id, attachment)
      if (!await matchConfig(acquired.id, acquired.attachment, source)) { await release(acquired.id, acquired.attachment); return { ok: false, reason: 'unavailable' } }
      return { ok: true, taskId: acquired.id, attachment: acquired.attachment }
    } catch (error) {
      if (acquired) await release(acquired.id, acquired.attachment)
      if (!disposed) emitDiagnosticFailure('task', error, { stage: 'connecting' })
      return { ok: false, reason: 'missing' }
    } finally {
      acquiring -= 1
    }
  }

  async function cancelTask(id: string, options?: { confirm?: boolean, graceMs?: number }): Promise<{ ok: boolean, confirmed: boolean } | void> {
    const attachment = sessions.get(id)
    if (!attachment?.attached) {
      return options?.confirm ? { ok: false, confirmed: false } : undefined
    }
    const prep = preparingPrompts.get(id)
    if (prep && prep.attachment === attachment && !prep.cancelled) {
      prep.cancel()
      questions.declineTask(id)
      operations.clearStopUnconfirmed?.(id)
      if (current(id, attachment)) emit({ type: 'task_end', taskId: id, stopReason: 'cancelled', message: stoppedMessage() })
      return options?.confirm ? { ok: true, confirmed: true } : undefined
    }
    const onForced = () => {
      if (current(id, attachment)) emit({ type: 'task_end', taskId: id, stopReason: 'cancelled', message: stoppedMessage(), stopUnconfirmed: true })
    }
    if (options?.confirm) {
      if (operations.cancelConfirmed) {
        const res = await operations.cancelConfirmed(id, onForced, options.graceMs !== undefined ? { graceMs: options.graceMs } : undefined)
        if (res.ok) questions.declineTask(id)
        return res
      }
      const started = await operations.cancelInTime(id, onForced, options.graceMs !== undefined ? { graceMs: options.graceMs } : undefined)
      if (started) questions.declineTask(id)
      return { ok: started, confirmed: started }
    }
    await operations.cancelInTime(id, onForced, options?.graceMs !== undefined ? { graceMs: options.graceMs } : undefined)
  }

  async function closeTask(id: string) {
    const attachment = sessions.get(id)
    if (!attachment) return
    preparingPrompts.get(id)?.cancel()
    operations.clearStopUnconfirmed?.(id)
    sessions.delete(id)
    if (!attachment.attached) return
    await closeNative(id, async () => {
      await operations.cancelInTime(id, () => {})
      questions.declineTask(id)
    })
  }

  /** A session nobody watches (a schedule's run): what it would ask the user is refused (dsh-bridge.ts), not waited for. */
  async function startUnattendedTask({ cwd }: { cwd: string }): Promise<Started> {
    const started = await start({ cwd })
    if (!started.ok) return started
    const { taskId, attachment } = started
    if (!current(taskId, attachment)) return { ok: false, reason: 'unavailable' }
    attachment.unattended = true
    return { ok: true, taskId }
  }

  async function promptTask(taskId: string, text: string, meta?: TaskDispatchMeta, images: readonly TaskPromptImage[] = []) {
    if (disposed) return
    const attachment = sessions.get(taskId)
    if (!attachment?.attached) { emit({ type: 'task_end', taskId, stopReason: 'error', message: goneMessage() }); return }
    if (operations.has?.(taskId) || operations.isStopUnconfirmed?.(taskId)) {
      emit({ type: 'task_end', taskId, stopReason: 'error', message: stoppedMessage() })
      return
    }
    const hasImages = images.length > 0
    if (hasImages && !canSeeImages()) {
      emit({ type: 'task_end', taskId, stopReason: 'error', message: noImagesMessage() })
      return
    }
    const effectiveMeta: TaskDispatchMeta | undefined = attachment.unattended
      ? { origin: 'unattended' }
      : meta
    const formatError = attachment.unattended ? describeUnattendedError : describeError
    const errorDomain = attachment.unattended ? 'schedule' : 'task'
    const rawPrompt = text
    const prep = {
      attachment,
      cancelled: false,
      cancel: () => {
        prep.cancelled = true
        if (preparingPrompts.get(taskId) === prep) preparingPrompts.delete(taskId)
      },
    }
    preparingPrompts.set(taskId, prep)
    let selectedModel: { provider?: string, model?: string } | undefined
    try {
      const picked = selectTaskModel
        ? await selectTaskModel({ sessionId: taskId, prompt: rawPrompt, resumed: attachment.resumed, hasImages })
        : undefined
      if (picked && typeof picked === 'object') selectedModel = picked
      if (prep.cancelled || !current(taskId, attachment)) return
      text = await preparePrompt(taskId, text, effectiveMeta)
    } catch (error) {
      if (!disposed) emitDiagnosticFailure(errorDomain, error, { stage: 'sending', identities: { sessionId: taskId } })
      if (!prep.cancelled && current(taskId, attachment)) emit({ type: 'task_end', taskId, stopReason: 'error', message: formatError(error) })
      return
    } finally {
      if (preparingPrompts.get(taskId) === prep) preparingPrompts.delete(taskId)
    }
    if (prep.cancelled || !current(taskId, attachment)) return
    if (selectedModel?.model) {
      emit({
        type: 'task_model',
        taskId,
        model: selectedModel.model,
        ...(selectedModel.provider ? { provider: selectedModel.provider } : {}),
      })
    }
    attachment.resumed = true
    const prompt: readonly HostPromptBlock[] = images.length
      ? [...images.map(imageToBlock), ...(text ? [{ type: 'text' as const, text }] : [])]
      : [{ type: 'text' as const, text }]
    await operations.run({
      sessionId: taskId,
      prompt,
      role: attachment.unattended ? 'unattended' : 'task',
      onEnd: response => {
        if (current(taskId, attachment)) {
          emit({ type: 'task_end', taskId, stopReason: response.stopReason, ...(response.unconfirmed ? { stopUnconfirmed: true } : {}) })
        }
      },
      onLateSettled: () => {
        if (current(taskId, attachment)) {
          emit({ type: 'task_stop_settled', taskId })
        }
      },
      onError: error => {
        if (!disposed) emitDiagnosticFailure(errorDomain, error, { stage: 'sending', identities: { sessionId: taskId } })
        if (current(taskId, attachment)) emit({ type: 'task_end', taskId, stopReason: 'error', message: formatError(error) })
      },
    })
  }

  return {
    has,
    startUnattendedTask,
    promptTask,
    cancelTask,
    closeTask,
    resumeTask: async (request: Parameters<typeof resume>[0]): Promise<Started> => resultOf(await resume(request)),
    startTask: async (options?: Parameters<typeof start>[0]): Promise<Started> => resultOf(await start(options)),
    taskOf: (id: string) => has(id) ? id : null,
    isUnattended: (id: string) => sessions.get(id)?.unattended === true,
    async steerTask(id: string, text: string, meta?: TaskDispatchMeta): Promise<SteerResult> {
      const attachment = sessions.get(id)
      if (!attachment?.attached) return { ok: false, reason: 'missing', delivery: 'not-sent' }
      const effectiveMeta: TaskDispatchMeta | undefined = attachment.unattended
        ? { origin: 'unattended' }
        : meta
      const result = await steer(id, text, effectiveMeta)
      if (!current(id, attachment)) {
        return result.delivery === 'not-sent' ? result : { ok: false, reason: 'unavailable' }
      }
      return result
    },
    waits: (id: string) => has(id) ? { permissions: permissions.pendingFor(id), questions: questions.pendingOf(id) } : { permissions: [], questions: [] },
    workingCount() {
      const waiting = permissions.waitingSessions()
      const preparing = [...preparingPrompts.entries()].filter(([id, item]) => !item.cancelled && has(id) && !waiting.has(id)).length
      return operations.count(id => has(id) && !waiting.has(id)) + preparing
    },
    busyCount() {
      const preparing = [...preparingPrompts.entries()].filter(([id, item]) => !item.cancelled && has(id)).length
      return acquiring + retiring.size + operations.count(id => has(id)) + preparing
    },
    dispose() {
      disposed = true
      for (const prep of preparingPrompts.values()) prep.cancel()
      preparingPrompts.clear()
      sessions.clear()
    },
  }
}

export type DshTaskSessions = ReturnType<typeof createDshTaskSessions>
