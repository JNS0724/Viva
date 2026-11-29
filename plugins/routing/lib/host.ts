/**
 * The plugin's side of the routing channel (src/shared/request-routing/channel.ts): the app binds main sessions and
 * answers every decision passed to it, accepted with a receipt for each action, or refused with the reason.
 */
import { randomUUID } from 'node:crypto'
import { LONG_TOOL_TIMEOUT_MS } from '../../../src/shared/request-budget.ts'
import { RequestTimeout } from '../../../src/shared/request-budget.ts'
import { asBind, asDecided, asForeground, asTaskRoute, type Decided, type FastOutcome, type RoutingTaskRoute } from '../../../src/shared/request-routing/channel.ts'

/** Starting a task can take a while (dsh opens its session and connects the user's MCP servers). */
const DECIDE_WAIT_MS = LONG_TOOL_TIMEOUT_MS

/**
 * A decision sent that got no answer: it did not come in time, the turn stopped, or the app went away. The host may
 * have taken it all the same (it keeps a decision before carrying out its actions), so this is no refusal: the request
 * is not routed again, and what became of it is the host's record.
 */
export interface Unanswered { accepted: 'unanswered', reason: string }

export function createHostChannel(port: NodeJS.Process, { onBind, onForeground, onRouteTask }: {
  onBind: (sessionId: string) => void
  onForeground?: (sessionId: string | null) => void
  onRouteTask?: (request: Omit<RoutingTaskRoute, 'type' | 'version' | 'id'>) => Promise<{ ok: boolean, provider?: string, model?: string }>
}) {
  const waiting = new Map<string, (decided: Decided | Unanswered) => void>()
  const send = (message: object) => { if (port.connected) port.send!(message, () => {}) }

  const receive = (message: unknown) => {
    const bind = asBind(message)
    if (bind) {
      onBind(bind.sessionId)
      send({ type: 'routing_bound', version: 1, id: bind.id })
      return
    }
    const fg = asForeground(message)
    if (fg) {
      onForeground?.(fg.sessionId)
      return
    }
    const routeTask = asTaskRoute(message)
    if (routeTask) {
      if (!onRouteTask) {
        send({ type: 'routing_task_routed', version: 1, id: routeTask.id, ok: false })
        return
      }
      void onRouteTask({
        sessionId: routeTask.sessionId,
        ...(routeTask.preferredProvider ? { preferredProvider: routeTask.preferredProvider } : {}),
        ...(routeTask.foregroundModel ? { foregroundModel: routeTask.foregroundModel } : {}),
        ...(routeTask.modality ? { modality: routeTask.modality } : {}),
        ...(routeTask.resumed !== undefined ? { resumed: routeTask.resumed } : {}),
      }).then(
        result => send({
          type: 'routing_task_routed',
          version: 1,
          id: routeTask.id,
          ok: result.ok,
          ...(result.provider ? { provider: result.provider } : {}),
          ...(result.model ? { model: result.model } : {}),
        }),
        () => send({ type: 'routing_task_routed', version: 1, id: routeTask.id, ok: false }),
      )
      return
    }
    const decided = asDecided(message)
    if (decided) waiting.get(decided.id)?.(decided)
  }
  port.on('message', receive)

  /** The host's answer to a decision, or unanswered when none comes in time, the turn is stopped, or the app goes. */
  function decide(sessionId: string, requestId: string, plan: unknown, signal?: AbortSignal): Promise<Decided | Unanswered> {
    const id = randomUUID()
    return new Promise((resolve) => {
      const done = (decided: Decided | Unanswered) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); waiting.delete(id); resolve(decided) }
      const abort = () => done({ accepted: 'unanswered', reason: signal?.reason instanceof RequestTimeout ? '应用没有及时答复这次提交' : '本轮已停止' })
      const timer = setTimeout(() => done({ accepted: 'unanswered', reason: '应用没有及时答复这次提交' }), DECIDE_WAIT_MS)
      waiting.set(id, done)
      signal?.addEventListener('abort', abort, { once: true })
      send({ type: 'routing_decide', version: 1, id, sessionId, requestId, plan })
    })
  }

  /** What the fast lane made of an interjection, for the app's record. */
  function reportFast(sessionId: string, requestId: string, outcome: FastOutcome, reason: string | null, ms: number) {
    send({ type: 'routing_fast', version: 1, sessionId, requestId, outcome, reason, ms })
  }

  function close() {
    port.off('message', receive)
    for (const done of [...waiting.values()]) done({ accepted: 'unanswered', reason: '与应用的连接已断开' })
  }

  return { decide, reportFast, close }
}
