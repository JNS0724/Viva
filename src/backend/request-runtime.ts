import { randomUUID } from 'node:crypto'
import { emitDiagnostic, emitDiagnosticFailure, withOperation } from '../diagnostics/node/context.ts'
import { t } from '../shared/i18n/translate.ts'
import type { ImageRef } from '../shared/images.ts'
import { isTaskAction, parsePlan, type Receipt, type TaskAction, type TriageStage } from '../shared/request-routing/protocol.ts'
import type { Decided } from '../shared/request-routing/channel.ts'
import type { Apply } from './journal.ts'
import type { RequestKind, RequestStore, StoredRequest } from './request-store.ts'

/**
 * The host's side of request routing (docs/agent-routing-design.md §3, §11): the authority on every request of the
 * main conversation. It gives each one its id as it arrives, accepts a decision for it only through the protocol
 * (src/shared/request-routing/protocol.ts), and carries out the decision's task actions after the decision commits,
 * keeping a receipt for each. Every change goes through the event core with its event, which records ids and kinds,
 * never what the user or the model wrote.
 */

export type RequestFailure = 'unrouted' | 'turn_error' | 'cancelled' | 'undelivered' | 'interrupted'

export interface RequestPlace {
  sessionId: string, conversationId: string | null, cwd: string | null, images?: readonly ImageRef[], isHalted?: () => boolean
}

export interface RequestTasks {
  start: (task: { title: string, brief: string, goal?: string }, place: RequestPlace) => Promise<{ taskId: string }>
  message: (taskId: string, text: string, place: RequestPlace) => Promise<unknown>
  stop: (taskId: string, place: RequestPlace) => Promise<unknown>
  triage?: (taskId: string, stage: TriageStage, place: RequestPlace, options?: { allowLiveStopping?: boolean }) => Promise<unknown>
}

const resolvedTaskId = (result: unknown, fallback: string): string =>
  result && typeof result === 'object' && typeof (result as { taskId?: unknown }).taskId === 'string' && (result as { taskId: string }).taskId
    ? (result as { taskId: string }).taskId
    : fallback

const sameOrPrefixTaskId = (a: string, b: string): boolean => {
  const left = a.trim().toLowerCase()
  const right = b.trim().toLowerCase()
  if (!left || !right) return false
  if (left === right) return true
  return (left.length >= 8 && right.startsWith(left)) || (right.length >= 8 && left.startsWith(right))
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const NOT_SENT = '本轮已结束，这一步没有执行'

export function createRequestRuntime({
  store,
  apply,
  tasks,
  activeTurn,
  onDelegated,
  now = Date.now,
  newId = () => `r-${randomUUID()}`,
}: {
  store: RequestStore
  apply: Apply
  tasks: RequestTasks
  /** Optional turn-ownership check: refuses routing during a report turn or after a request's owning turn ended. */
  activeTurn?: (sessionId: string) => { id: string, by: '' | 'user' | 'task', stopping?: boolean } | null
  /** Invoked whenever a task action (`start | message | stop`) succeeds for a request. */
  onDelegated?: (info: { requestId: string, sessionId: string, turnId: string | null, receipt: Receipt }) => void
  now?: () => number
  newId?: () => string
}) {
  const carrying = new Map<string, { sessionId: string, turnId: string | null }>()
  const halted = new Set<string>()

  /** A request of the main conversation, as it arrives; its id goes into the header the agent reads it under. */
  function receive({ id = newId(), sessionId, turnId = null, conversationId, cwd, kind, sourceId, images }: {
    id?: string, sessionId: string, turnId?: string | null, conversationId: string | null, cwd: string | null, kind: RequestKind, sourceId?: string, images?: readonly ImageRef[],
  }): string {
    apply('request.received', { requestId: id, kind, ...(turnId ? { turnId } : {}) }, () =>
      store.add({ id, sessionId, turnId, conversationId, cwd, kind, sourceId, images, at: now() }))
    emitDiagnostic({ event: 'state.changed', operation: 'task.route', stage: 'received', identities: { requestId: id, sessionId, conversationId } })
    return id
  }

  /** Why this session may not decide that request now, or null. */
  function refusal(request: StoredRequest | null, requestId: string, sessionId: string): string | null {
    const turn = activeTurn?.(sessionId)
    if (turn?.by === 'task') return '当前是后台任务结果汇报轮，没有待路由的用户【请求 ID】，无需调用 commit_route'
    if (!request || request.sessionId !== sessionId) return `没有待处理的请求 ${requestId}；只能处理系统给出的【请求 ID】`
    if (request.status === 'decided') return `请求 ${requestId} 已经提交过决策，不能再改；用户的纠正会作为新请求送来`
    if (request.status === 'failed') return `请求 ${requestId} 已经结束，不能再提交`
    if (turn?.stopping) return `本轮正在停止，请求 ${requestId} 不能再提交`
    if (request.turnId && turn && turn.id && turn.id !== request.turnId) return `请求 ${requestId} 所属轮次已结束，不能再提交`
    return null
  }

  async function perform(
    request: StoredRequest,
    action: TaskAction,
    meta: { title: string, goal?: string, allowLiveStopping?: boolean },
  ): Promise<{ receipt: Receipt, stopConfirmed?: boolean }> {
    const { sessionId, conversationId, cwd, images } = request
    const place: RequestPlace = {
      sessionId,
      conversationId,
      cwd,
      isHalted: () => halted.has(request.id) || Boolean(activeTurn?.(sessionId)?.stopping),
      ...(images.length ? { images } : {}),
    }
    try {
      if (action.kind === 'start') {
        const started = await tasks.start({ title: meta.title, brief: action.brief, ...(meta.goal ? { goal: meta.goal } : {}) }, place)
        return { receipt: { kind: 'start', ok: true, taskId: started.taskId } }
      }
      if (action.kind === 'message') {
        const out = await tasks.message(action.taskId, action.text, place)
        return { receipt: { kind: 'message', ok: true, taskId: resolvedTaskId(out, action.taskId) } }
      }
      if (action.kind === 'stop') {
        const out = await tasks.stop(action.taskId, place)
        const taskId = resolvedTaskId(out, action.taskId)
        const rec = out && typeof out === 'object' ? out as { stopped?: unknown, confirmed?: unknown } : null
        const unconfirmedLiveStop = Boolean(
          rec && (
            ('confirmed' in rec && rec.confirmed !== true && rec.stopped !== false)
            || (!('confirmed' in rec) && rec.stopped === true)
          ),
        )
        if (unconfirmedLiveStop) {
          return {
            receipt: { kind: 'stop', ok: false, error: t('main.acp-bridge.stopped.a.command.started.earlier.did.not') },
            stopConfirmed: false,
          }
        }
        const stopConfirmed = Boolean(rec && rec.confirmed === true)
        return { receipt: { kind: 'stop', ok: true, taskId }, stopConfirmed }
      }
      if (!tasks.triage) throw new Error('no task triage in this runtime')
      const out = await tasks.triage(action.taskId, action.stage, place, { allowLiveStopping: meta.allowLiveStopping })
      return { receipt: { kind: 'triage', ok: true, taskId: resolvedTaskId(out, action.taskId) } }
    } catch (error) {
      return { receipt: { kind: action.kind, ok: false, error: errorText(error) } }
    }
  }

  async function decide({ requestId, sessionId, plan: raw }: { requestId: string, sessionId: string, plan: unknown }): Promise<Decided> {
    const request = store.get(requestId)
    const refused = refusal(request, requestId, sessionId)
    if (refused || !request) return { accepted: false, reason: refused ?? '' }
    const parsed = parsePlan(raw)
    if ('problem' in parsed) return { accepted: false, reason: parsed.problem }
    const { plan } = parsed
    const accepted = apply('request.decided', { requestId, actions: plan.actions.map(action => action.kind) }, () => store.decide(requestId, plan, now())).value
    if (!accepted) return { accepted: false, reason: refusal(store.get(requestId), requestId, sessionId) ?? `请求 ${requestId} 不能再提交` }
    emitDiagnostic({ event: 'state.changed', operation: 'task.route', stage: 'claim', identities: { requestId, sessionId }, metrics: { count: plan.actions.length } })
    carrying.set(requestId, { sessionId, turnId: request.turnId })
    const delegated = plan.goals.filter(goal => goal.disposition === 'delegate').map(goal => goal.goal)
    let starts = 0
    try {
      const receipts = new Array<Receipt>(plan.actions.length)
      const startMetaByIdx = new Map<number, { title: string, goal?: string }>()
      for (const [idx, action] of plan.actions.entries()) {
        if (action.kind === 'start') {
          const goal = delegated[starts++]
          startMetaByIdx.set(idx, { title: action.title ?? goal ?? '', goal })
        }
      }
      // Execute `stop` actions before `triage` actions so a live task's `triage` is admitted ONLY after
      // its paired `stop` actually succeeded in this decision, regardless of array order.
      const ordered = plan.actions
        .map((action, idx) => ({ action, idx, rank: action.kind === 'triage' ? 1 : 0 }))
        .sort((a, b) => a.rank - b.rank || a.idx - b.idx)

      const confirmedStoppedIds = new Set<string>()
      const failedStopIds = new Set<string>()
      for (const { action, idx } of ordered) {
        if (!isTaskAction(action)) {
          receipts[idx] = { kind: action.kind, ok: true }
          continue
        }
        const startMeta = startMetaByIdx.get(idx) ?? { title: '' }
        const blockedByFailedStop = action.kind === 'triage'
          && [...failedStopIds].some(failedId => sameOrPrefixTaskId(failedId, action.taskId))
        const allowLiveStopping = action.kind === 'triage'
          && !blockedByFailedStop
          && [...confirmedStoppedIds].some(stoppedId => sameOrPrefixTaskId(stoppedId, action.taskId))
        let receipt: Receipt
        if (halted.has(requestId)) {
          receipt = { kind: action.kind, ok: false, error: NOT_SENT }
        } else if (blockedByFailedStop) {
          receipt = { kind: 'triage', ok: false, error: t('main.requests.triage.live.must.stop') }
        } else {
          const performed = await withOperation(
            'task.route',
            () => perform(request, action, { ...startMeta, allowLiveStopping }),
            { stage: 'dispatch', identities: { requestId, sessionId, methodId: action.kind }, metrics: { count: idx } },
          )
          receipt = performed.receipt
          if (action.kind === 'stop') {
            if (!receipt.ok) {
              failedStopIds.add(action.taskId)
            } else if (performed.stopConfirmed && receipt.taskId) {
              confirmedStoppedIds.add(receipt.taskId)
            }
          }
        }
        if (receipt.ok) {
          onDelegated?.({ requestId, sessionId, turnId: request.turnId, receipt })
        }
        receipts[idx] = receipt
        try {
          apply('request.acted', { requestId, idx, kind: action.kind, ok: receipt.ok }, () => store.settle(requestId, idx, receipt, now()))
          emitDiagnostic({ event: 'state.changed', operation: 'task.route', stage: 'checkpoint', identities: { requestId, sessionId, methodId: action.kind }, metrics: { count: idx, ok: receipt.ok } })
        } catch (error) {
          emitDiagnosticFailure('task.route', error, { stage: 'waiting', identities: { requestId, sessionId, methodId: action.kind }, metrics: { count: idx } })
        }
      }
      return { accepted: true, receipts }
    } finally {
      carrying.delete(requestId)
      halted.delete(requestId)
    }
  }

  /** A request that got no decision; false when it was decided or ended already, or is not this session's. */
  function fail({ requestId, sessionId, reason }: { requestId: string, sessionId: string, reason: RequestFailure }): boolean {
    if (store.get(requestId)?.sessionId !== sessionId) return false
    return apply('request.failed', { requestId, reason }, () => store.fail(requestId, reason, now())).value
  }

  /**
   * A turn of the main conversation ended: what that turn left undecided fails for the reason the turn ended, and any
   * decision still carrying out for that turn sends nothing more. Requests registered for a subsequent turn are kept.
   */
  function endTurn({ sessionId, turnId, reason }: { sessionId: string, turnId?: string | null, reason: Exclude<RequestFailure, 'undelivered' | 'interrupted'> }): string[] {
    for (const [requestId, owner] of carrying) {
      if (owner.sessionId === sessionId && (!turnId || !owner.turnId || owner.turnId === turnId)) {
        halted.add(requestId)
      }
    }
    return store.undecided(sessionId, turnId).filter(requestId => apply('request.failed', { requestId, reason }, () => store.fail(requestId, reason, now())).value)
  }

  /**
   * At launch: requests the last run left undecided fail (their turn is gone), and task actions it left without a
   * receipt become uncertain; neither is done again.
   */
  function recover(): { failed: number, uncertain: number } {
    const undecided = store.undecided()
    for (const requestId of undecided) apply('request.failed', { requestId, reason: 'interrupted' }, () => store.fail(requestId, 'interrupted', now()))
    const unsettled = store.unsettled()
    if (unsettled) apply('request.uncertain', { actions: unsettled }, () => store.markUncertain(now()))
    emitDiagnostic({ event: 'operation.progress', operation: 'task.route', stage: 'recovering', metrics: { completedCount: undecided.length, pendingCount: unsettled } })
    return { failed: undecided.length, uncertain: unsettled }
  }

  return { receive, decide, fail, endTurn, recover }
}

export type RequestRuntime = ReturnType<typeof createRequestRuntime>
