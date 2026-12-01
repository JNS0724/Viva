import { LONG_TOOL_TIMEOUT_MS } from '../../src/shared/request-budget.ts'
/**
 * viva-routing (docs/agent-routing-design.md): the main agent routes every request of the conversation; the work goes
 * to tasks. The app binds the main session before each prompt and puts each request under its header
 * (src/backend/acp-bridge.ts); this plugin narrows that session to the main agent's tools and persona, keeps the
 * turn's ledger (lib/ledger.ts), passes each commit_route to the app, which decides it (lib/host.ts), guards every
 * call (lib/policy.ts), shows text only once a request may be answered (lib/assistant-stream.ts, the stream contract)
 * and hands words said mid-answer to a task at once when that is plain (lib/fast-lane.ts). Tasks are never bound.
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type MessageSource } from '@deepseek-ai/dsh-llm'
import * as persona from '@deepseek-ai/dsh-persona'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { requestsIn } from '../../src/shared/request-routing/header.ts'
import { classifyMainUserMessage } from '../../src/shared/request-routing/message-kind.ts'
import { createTasksChannel } from '../tasks/lib/channel.ts'
import { installAssistantStream } from './lib/assistant-stream.ts'
import { COMMIT_DESCRIPTION, COMMIT_PARAMETERS, MAX_NOTICE_CHARS } from './lib/commit.ts'
import { deferCode, fastInput, fastNotice, fastPlan, fastTasks, parseFastDecision, type FastHandover } from './lib/fast-lane.ts'
import type { FastOutcome } from '../../src/shared/request-routing/channel.ts'
import { admitFastNotice, admitReport, atStep, claimFast, decide, decisionProblem, EMPTY_LEDGER, hasOpenWork, hasPendingRequest, hasSpeakingRequest, mayShow, register, repairs, settleFast, settleSpoken, statusOfPlan, type Ledger, type RequestStatus } from './lib/ledger.ts'
import { admit, grantPlan, INITIAL_TURN_GRANTS, layerOf, MAIN_SCOPE, ROUTE_TOOL, type TurnGrants } from './lib/policy.ts'
import { createHostChannel } from './lib/host.ts'
import { SUBAGENT_TOOLS } from '../../src/shared/subagent-tools.ts'
import { stepNote, withIncoming } from './lib/recent-tasks.ts'
import { routingModelHistory } from './lib/model-history.ts'
import { completeFastRouting } from './lib/model-call.ts'
import { createRuntimeModelPool } from './lib/runtime-pool.ts'
import { enableMainToolBudgets, executeToolCall, isMemoryTool } from '../../src/shared/node/tool-call-budget.ts'

export const name = 'viva-routing'
export const inject = ['agents', 'tools', 'llm']
/** The main agent's persona (src/backend/app-plugins.ts ROUTING_PERSONA): it shadows the profile's, which tasks keep. */
export const Config = z.object({ prefix: z.string().required(), suffix: z.string().default('') })

const MAX_REPAIRS = 2
const FAST_WAIT_MS = 20_000
const TASK_LIST_WAIT_MS = 5_000

const textOf = (content: unknown) => (Array.isArray(content) ? content as Array<{ type?: string, text?: string }> : []).filter(part => part.type === 'text').map(part => part.text ?? '').join('')
/** Settles when the signal aborts. */
const once = (signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
/**
 * A note to the main agent (a reminder, the fast lane's notice): a user message that says it comes from this plugin,
 * so nothing reads it as the user's words (the memory plugin's extractor, the history). dsh's types list only its own
 * source kinds; this one is cast here, in one place.
 */
const isReplacement = (event: object) =>
  'surfaceOp' in event && (event as { surfaceOp?: unknown }).surfaceOp !== undefined && (event as { surfaceOp?: unknown }).surfaceOp !== 'append'
const isFastNoticeSource = (source: unknown): boolean =>
  Boolean(source && typeof source === 'object' && (source as { kind?: unknown }).kind === name && (source as { fastNotice?: unknown }).fastNotice === true)
const userNote = (text: string) => createUserMessage({ source: { kind: name } as unknown as MessageSource, content: [{ type: 'text', text }] })
const fastNoticeNote = (text: string) => createUserMessage({ source: { kind: name, fastNotice: true } as unknown as MessageSource, content: [{ type: 'text', text }] })
const NEXT = {
  failed: '有动作没有办成（见 receipts），请在下一步如实告诉用户哪件事没办成、原因和可以怎么做。',
  answering: '请在下一步回答这个请求。',
  asking: '请在下一步把问题问出来，然后结束。',
  acting: '请在下一步调用 app_action 里写的工具（每个只能一次），然后用一句话告诉用户结果。',
  continuing: '已交接，界面会显示任务卡片；继续把仍在进行的回答说完，在结尾用一句话提一下这件事已经交给后台，只说一次。',
  reportContinuing: '已交接，界面会显示任务卡片（notice 尚未发出，与 commit_route 同一步的正文也不会显示）；请在下一步把【后台任务结束】的结果汇报给用户，并在结尾用一句话提一下这件事已经交给后台，只说一次。',
  reportReminder: '（与 commit_route 同一步的正文不会显示；本轮还有【后台任务结束】尚未向用户汇报，请一并转达任务结果。）',
  fastReportReminder: '【补充提醒】前一步尚未完成路由时生成的正文没有显示给用户，本轮【后台任务结束】的结果仍未汇报；请在这一步把后台任务结果完整汇报给用户，并按上述调度通知如实说明新事项的处理状态。',
  handed: '已交接，界面已显示你的 notice 和任务卡片；结束本轮，不要等待任务结果。',
  tell: '已交接；请在下一步用一句话告诉用户交给了哪个任务、去做什么，然后结束，不要等待任务结果。',
  unanswered: '提交已发出，但应用没有确认结果，可能已经办了：不要再为它提交 commit_route；请在下一步告诉用户这件事已提交、结果待确认，可以稍后在后台任务里查看。',
} as const

export function apply(ctx: Context, config: { prefix: string, suffix?: string }, port: NodeJS.Process = process) {
  if (typeof port.send !== 'function') return

  // ── State: which sessions are main, the ledger of each one's turn, the grants its app_actions gave, fast work, and
  // how many turns each has ended (what the fast lane started in one tells only that one).
  const mains = new Set<string>()
  const narrowed = new WeakSet<Agent>()
  const ledgers = new Map<string, Ledger>()
  const grants = new Map<string, TurnGrants>()
  const fastWork = new Map<string, Set<Promise<void>>>()
  const turnsEnded = new Map<string, number>()
  /** The requests of each main session's turn that have had their note of recent tasks (lib/recent-tasks.ts). */
  const noted = new Map<string, ReadonlySet<string>>()
  const turnOf = (id: string) => turnsEnded.get(id) ?? 0
  const ledgerOf = (id: string) => ledgers.get(id) ?? EMPTY_LEDGER
  const update = (id: string, change: (ledger: Ledger) => Ledger) => { const next = change(ledgerOf(id)); ledgers.set(id, next); return next }

  // ── Role: a main session gets the main agent's tools and persona before its first step is assembled: of its scope
  // the global tools there are (a plugin that did not load has none), and commit_route, its own, which tasks never see.
  function narrow(agent: Agent) {
    if (!mains.has(String(agent.session.id)) || narrowed.has(agent)) return
    narrowed.add(agent)
    enableMainToolBudgets(agent, notice => {
      if (port.connected) port.send?.(notice, () => {})
    })
    agent.ctx.tools.restrict({ allow: MAIN_SCOPE.filter(tool => tool !== ROUTE_TOOL && ctx.tools.get(tool)) })
    agent.ctx.tools.register(routeTool())
    agent.ctx.plugin(persona, { prefix: config.prefix, suffix: config.suffix ?? '' })
  }
  // A sub-agent gets read-only lookups only (shared/subagent-tools.ts): dsh 0.2.1 no longer filters its tools itself.
  const narrowSubagent = (agent: Agent) => {
    if (agent.session.header.origin !== 'subagent') return
    agent.ctx.tools.restrict({ allow: SUBAGENT_TOOLS.filter(tool => ctx.tools.get(tool)) })
  }
  const runtimePool = createRuntimeModelPool(ctx, {
    isMainSession: sessionId => mains.has(sessionId),
  })
  ctx.on('agent/created', ({ agent }) => { narrow(agent); narrowSubagent(agent); return undefined })

  const host = createHostChannel(port, {
    onBind: (sessionId) => {
      mains.add(sessionId)
      runtimePool.noteMainBound(sessionId)
      const agent = ctx.agents.get(SessionId(sessionId))
      if (agent) narrow(agent)
    },
    onForeground: (sessionId) => {
      runtimePool.setForegroundSession(sessionId)
    },
    onRouteTask: (request) => runtimePool.routeTaskSession(request),
  })
  const tasks = createTasksChannel({ send: port.send.bind(port), on: port.on.bind(port), off: port.off.bind(port) }, TASK_LIST_WAIT_MS)
  const onSteer = (raw: unknown) => {
    const message = raw as { type?: string, sessionId?: unknown, text?: unknown, fast?: unknown } | null
    if (message?.type === 'steer' && message.fast === true && typeof message.sessionId === 'string' && typeof message.text === 'string') {
      fastLane(message.sessionId, message.text)
    }
  }
  port.on('message', onSteer)
  port.channel?.unref?.()
  ctx.effect(() => () => { host.close(); tasks.close(); port.off('message', onSteer) }, 'routing channel')

  // ── Ledger: requests come in with the user's messages, reports hold the turn open to speak; both end with the turn.
  ctx.on('session/event', (session, event) => {
    const id = String(session.id)
    if (!mains.has(id) || event.type !== 'user/message' || isReplacement(event)) return
    const data = event.data as { content?: unknown, source?: unknown }
    if (isFastNoticeSource(data.source)) {
      update(id, admitFastNotice)
      return
    }
    const text = textOf(data.content)
    const kind = classifyMainUserMessage(data.source, text)
    if (kind === 'report') {
      update(id, admitReport)
      return
    }
    if (kind !== 'human') return
    for (const request of requestsIn(text)) update(id, ledger => register(ledger, request.id))
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    const id = String(payload.agent.session.id)
    if (mains.has(id)) update(id, ledger => atStep(ledger, payload.step))
    const decision = await next()
    if (!mains.has(id) || decision.kind === 'reject' || payload.signal.aborted) return decision
    // Requests coming into this step (the turn's first, or words said while it runs): the tasks whose results came back a
    // short while ago go with them, once each (lib/recent-tasks.ts).
    const classified = decision.messages.map(message => {
      const text = textOf(message.content)
      return { kind: classifyMainUserMessage(message.source, text), text }
    })
    const incoming = classified.filter(item => item.kind !== 'other').map(item => item.text)
    const proposed = classified.filter(item => item.kind === 'human').flatMap(item => requestsIn(item.text).map(request => request.id))
    const step = stepNote(() => withIncoming(userTexts(payload.agent), incoming), [...Object.keys(ledgerOf(id).requests), ...proposed], noted.get(id) ?? new Set())
    noted.set(id, step.noted)
    const needsFastReportReminder = decision.messages.some(message => isFastNoticeSource(message.source))
      && (ledgerOf(id).reportPending || classified.some(item => item.kind === 'report'))
    const notes = [
      ...(step.note ? [userNote(step.note)] : []),
      ...(needsFastReportReminder ? [userNote(NEXT.fastReportReminder)] : []),
    ]
    return notes.length ? { ...decision, messages: [...decision.messages, ...notes] } : decision
  })

  /** What the conversation's user messages say, oldest first: requests, results coming back, the plugins' notes. */
  const userTexts = (agent: Agent) => routingModelHistory(agent.session).userTexts
  // The app fails what a turn leaves undecided (request-runtime.ts endTurn); leave unused by the turn goes with it.
  ctx.on('agent/status', ({ agent, status }) => {
    const id = String(agent.session.id)
    if (status !== 'idle' || !mains.has(id)) return
    ledgers.delete(id)
    grants.delete(id)
    noted.delete(id)
    turnsEnded.set(id, turnOf(id) + 1)
  })

  // ── Tools: the policy decides every call of the main agent before dsh asks the user to approve it (a call outside
  // the scope still reaches approval by its name); an app change uses up the grant that allowed it.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const id = String(exec.agent?.session.id ?? '')
    if (!mains.has(id)) return next()
    const decision = admit(grants.get(id) ?? INITIAL_TURN_GRANTS, exec.name, { hasPending: hasPendingRequest(ledgerOf(id)) })
    grants.set(id, decision.state)
    return decision.allowed ? next() : { kind: 'deny', reason: decision.reason ?? '' }
  }, { prepend: true })

  ctx.on('tools/execute', async (exec, next) => {
    const id = String(exec.agent?.session.id ?? '')
    if (mains.has(id) && !isMemoryTool(exec.name)) {
      const layer = layerOf(exec.name)
      return executeToolCall(exec, next, { declared: ctx.tools.get(exec.name, exec.agent, exec.toolSet)?.timeoutMs,
        mutates: layer === 'app-change' || layer === 'route', cooperativeReceipt: exec.name === ROUTE_TOOL })
    }
    const result = await next()
    const code = (result as { isError?: boolean, error?: { info?: { code?: unknown } } } | null)?.error?.info?.code
    if (result?.isError && exec.agent && exec.name === 'read_image' && code === 'IMAGE_UNSUPPORTED_MODEL' && !mains.has(id)) {
      const switched = await runtimePool.upgradeToImageModel(exec.agent).catch(() => null)
      if (switched) {
        const deferContext = (exec as unknown as { deferContext?: (msg: ReturnType<typeof userNote>) => void }).deferContext
        deferContext?.call(exec, userNote(`【读图模型已切换】已自动切换至支持读图的模型 ${switched.model}，请立即重新调用 read_image 读取该图片。`))
      }
    }
    return result
  })

  /** commit_route, registered on each main agent: the plan goes to the app, which decides it (lib/host.ts). */
  const routeTool = () => defineTool({
    name: ROUTE_TOOL, timeoutMs: LONG_TOOL_TIMEOUT_MS, description: COMMIT_DESCRIPTION, parameters: COMMIT_PARAMETERS,
    output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.text }] },
    execute: async (args, exec) => {
      if (!exec.agent) throw new Error('missing agent')
      const id = String(exec.agent.session.id), requestId = String(args.requestId)
      const problem = decisionProblem(ledgerOf(id), requestId)
      if (problem) throw new Error(problem)
      const plan = { goals: args.goals, actions: args.actions }
      const decided = await host.decide(id, requestId, plan, exec.signal)
      // Sent and not answered: the host may have taken it, so it is not routed again; the agent says it is unconfirmed.
      if (decided.accepted === 'unanswered') {
        update(id, l => decide(l, requestId, 'answering'))
        return { text: JSON.stringify({ accepted: 'unknown', requestId, reason: decided.reason, next: NEXT.unanswered }) }
      }
      if (!decided.accepted) {
        const suffix = ledgerOf(id).reportPending ? '（【后台任务结束】不是用户请求，无需为它调用 commit_route；若没有其他待路由请求，请直接向用户汇报任务结果）' : ''
        throw new Error(`${decided.reason}${suffix}`)
      }
      const kinds = decided.receipts.map(receipt => receipt.kind)
      grants.set(id, grantPlan(grants.get(id) ?? INITIAL_TURN_GRANTS, plan))
      const failed = decided.receipts.some(receipt => !receipt.ok)
      const planned = statusOfPlan(kinds, failed)
      // A handover that ends the turn is said by its notice, shown as the turn's answer (without one, the agent says it
      // next). One made while the turn has more to say is mentioned at the end of that answer instead, said once.
      const notice = typeof args.notice === 'string' ? args.notice.trim().slice(0, MAX_NOTICE_CHARS) : ''
      const ends = planned === 'handed' && !hasOpenWork(decide(ledgerOf(id), requestId, planned))
      const told = ends && notice !== '' && stream.announce(id, notice, requestId)
      const status = ends && !told ? 'answering' : planned
      const ledger = update(id, l => decide(l, requestId, status))
      if (!hasOpenWork(ledger)) exec.concludeTurn()
      const baseNext = failed ? NEXT.failed : status === 'answering' && planned === 'handed' ? NEXT.tell
        : status === 'answering' || status === 'asking' || status === 'acting' ? NEXT[status]
        : hasOpenWork(ledger) ? (ledger.reportPending && !hasSpeakingRequest(ledger) ? NEXT.reportContinuing : NEXT.continuing) : NEXT.handed
      const next = ledger.reportPending && baseNext !== NEXT.reportContinuing ? `${baseNext}${NEXT.reportReminder}` : baseNext
      return { text: JSON.stringify({ accepted: true, requestId, receipts: decided.receipts, next }) }
    },
  })

  // ── End of a turn: nothing undecided is passed over while reminders are left; the fast lane is waited for.
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const id = String(agent.session.id)
    if (!mains.has(id)) return
    const pendingFast = fastWork.get(id)
    // Each is bounded on its own (its deadline to decide, then the host's to answer a plan sent), so the turn waits for
    // all of them: one that outlived its turn would come back to an idle agent, its outcome told to nobody. A stopped
    // turn waits for nothing and is reminded of nothing: the host has ended its requests (acp-bridge.ts cancel).
    if (pendingFast?.size && !signal.aborted) await Promise.race([Promise.allSettled([...pendingFast]), once(signal)])
    if (signal.aborted) return
    const plan = repairs(ledgerOf(id), MAX_REPAIRS)
    ledgers.set(id, plan.ledger)
    if (plan.retry.length) agent.steer(userNote(`【路由补交】以下请求还没有提交 commit_route：${plan.retry.join('、')}。先逐个提交有效路由再结束；不得直接用正文代替。`))
  })

  // ── Output: a main session's text shows only when its ledger lets it speak.
  const stream = installAssistantStream(
    ctx,
    port,
    (sessionId, step) => !mains.has(sessionId) || mayShow(ledgerOf(sessionId), step),
    sessionId => { if (mains.has(sessionId)) update(sessionId, settleSpoken) },
  )

  // ── Fast lane: words said mid-answer, handed to a task at once when that is plain, else left to the main agent.
  function fastLane(sessionId: string, text: string) {
    const request = requestsIn(text)[0]
    const agent = ctx.agents.get(SessionId(sessionId))
    if (!mains.has(sessionId) || !request || !agent || agent.status !== 'running') return
    const began = Date.now()
    const report = (outcome: FastOutcome, reason: string | null) => host.reportFast(sessionId, request.id, outcome, reason, Date.now() - began)
    const claimed = claimFast(ledgerOf(sessionId), request.id)
    if (!claimed) { report('late', null); return }
    ledgers.set(sessionId, claimed)
    const work = handOver(agent, sessionId, request.id, request.words)
      .then(({ decided, reason }) => { update(sessionId, l => settleFast(l, request.id, decided)); report(decided ? 'handed' : 'deferred', reason) })
      .catch((error: unknown) => {
        console.error('[routing] the fast lane failed; the main agent routes the request:', error instanceof Error ? error.message : String(error))
        update(sessionId, l => settleFast(l, request.id, null))
        report('failed', null)
      })
    const set = fastWork.get(sessionId) ?? new Set<Promise<void>>()
    fastWork.set(sessionId, set)
    set.add(work)
    void work.finally(() => set.delete(work))
  }

  /** The status the host's acceptance gave the request, or null when it is left to the main agent; with why, as a code. */
  async function handOver(agent: Agent, sessionId: string, requestId: string, words: string): Promise<{ decided: RequestStatus | null, reason: string | null }> {
    // Its notice goes only to the turn it was said in, still running: a turn stopped and another begun is not told.
    const turn = turnOf(sessionId)
    const stillOn = () => turnOf(sessionId) === turn && agent.status === 'running'
    const signal = AbortSignal.timeout(FAST_WAIT_MS)
    const listed = fastTasks(await tasks.request({ op: 'list', limit: 30 }, sessionId, signal))
    if (!stillOn()) return { decided: null, reason: 'turn ended' }
    const history = routingModelHistory(agent.session)
    const decision = parseFastDecision(
      await completeFastRouting(ctx, agent, fastInput({ recent: history.recent, tasks: listed, words }), signal, history.current, runtimePool.service),
      listed,
    )
    if (!history.current()) return { decided: null, reason: 'context changed' }
    if (!stillOn()) return { decided: null, reason: 'turn ended' }
    if (decision.decision === 'defer') return { decided: null, reason: deferCode(decision) }
    // The deadline is for deciding: a plan sent is the host's, and its answer is waited for as for the agent's own commit.
    const decided = await host.decide(sessionId, requestId, fastPlan(words, decision))
    if (decided.accepted === 'unanswered') {
      const canSteer = stillOn() && history.current()
      update(sessionId, l => settleFast(l, requestId, 'answering'))
      if (canSteer) agent.steer(fastNoticeNote(fastNotice(requestId, decision as FastHandover, null)))
      return { decided: 'answering', reason: 'unanswered' }
    }
    if (!decided.accepted) return { decided: null, reason: 'refused' }
    // Accepted, the request is decided at the host whatever its receipts say: a task action not done (no free slot,
    // say) is the agent's to tell, as after its own commit, not to route again. Settle the ledger before steering the
    // notice so DSH never drains the notice while the request still appears `'fast'`.
    const failed = decided.receipts.some(receipt => !receipt.ok)
    const nextStatus = statusOfPlan(decided.receipts.map(receipt => receipt.kind), failed)
    const canSteer = stillOn() && history.current()
    update(sessionId, l => settleFast(l, requestId, nextStatus))
    if (canSteer) agent.steer(fastNoticeNote(fastNotice(requestId, decision as FastHandover, decided.receipts)))
    return { decided: nextStatus, reason: failed ? 'not done' : null }
  }
}
