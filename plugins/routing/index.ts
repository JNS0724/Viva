import { LONG_TOOL_TIMEOUT_MS } from '../../src/shared/request-budget.ts'
/**
 * viva-routing (docs/agent-routing-design.md): the main agent routes every request of the conversation; the work goes
 * to tasks. The app binds the main session before each prompt and puts each request under its header
 * (src/backend/dsh-bridge.ts); this plugin narrows that session to the main agent's tools and persona, keeps the
 * turn's ledger (lib/ledger.ts), passes each commit_route to the app over viva-host's RPC channel, guards every
 * call (lib/policy.ts), and gates streamed text through viva-host (plugins/host/lib/turn-stream.ts). Tasks are never
 * bound.
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type MessageSource, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import { assertObjectJsonSchema, defineTool, validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { scheduleViolation } from '../../src/shared/node/schedule-rule.ts'
import { requestsIn } from '../../src/shared/request-routing/header.ts'
import { classifyMainUserMessage } from '../../src/shared/request-routing/message-kind.ts'
import { normalizeCommitRouteArgs, parsePlan } from '../../src/shared/request-routing/protocol.ts'
import {
  extractHumanSpans,
  parseProvenanceHeader,
  readLiftedProvenance,
  stripLeadingProvenanceHeader,
  validateHumanSpans,
} from '../../src/shared/request-routing/provenance.ts'
import { REPORT_HEAD } from '../../src/shared/task-report.ts'
import { assignShortTaskIds, renderWorkList, verifyTriageQuote } from '../../src/shared/work-list.ts'
import { COMMIT_DESCRIPTION, COMMIT_PARAMETERS, MAX_NOTICE_CHARS } from './lib/commit.ts'
import {
  admitReport,
  atStep,
  decide,
  dequeue,
  EMPTY_LEDGER,
  enqueue,
  hasHumanRequest,
  hasOpenWork,
  hasPendingRequest,
  hasSpeakingRequest,
  mayShow,
  register,
  repairs,
  settleSpoken,
  statusOfPlan,
  type Ledger,
} from './lib/ledger.ts'
import {
  admit,
  grantPlan,
  INITIAL_TURN_GRANTS,
  layerOf,
  MAIN_SCOPE,
  PEEK_TOOLS,
  ROUTE_TOOL,
  UNATTENDED_EXTRA_DENIED_TOOLS,
  WORKER_DENIED_TOOLS,
  type TurnGrants,
} from './lib/policy.ts'
import { SUBAGENT_TOOLS } from '../../src/shared/subagent-tools.ts'
import { recentNote, recentTasks, withIncoming } from './lib/recent-tasks.ts'
import { routingModelHistory } from './lib/model-history.ts'
import { createRuntimeModelPool } from './lib/runtime-pool.ts'
import { enableMainToolBudgets, executeToolCall, isMemoryTool } from '../../src/shared/node/tool-call-budget.ts'
import type { HostWorkerRole } from '../host/lib/service.ts'

export const name = 'viva-routing'
export const inject = ['agents', 'tools', 'llm', 'systemPrompt', 'vivaHost']
/** Personas injected per role: main overrides profile, unattended removes interactive/write guidance, subagent aligns with SUBAGENT_TOOLS. */
export const Config = z.object({
  prefix: z.string().required(),
  suffix: z.string().default(''),
  unattendedPrefix: z.string().default(''),
  subagentPrefix: z.string().default(''),
})

const MAX_REPAIRS = 2

const MAIN_MUTED_SECTIONS = Object.freeze([
  'harness:identity',
  'tool:bash',
  'tool:pwsh',
  'tool:jobs',
  'tool:pty',
  'tool:pty-panel',
  'tool:goal',
  'tool:workflow',
  'tool:ralph',
] as const)

const WORKER_MUTED_SECTIONS = Object.freeze(['harness:identity'] as const)
const UNATTENDED_MUTED_SECTIONS = Object.freeze(['harness:identity', 'tool:goal'] as const)

function preExecuteSchemaViolations(parameters: unknown, args: unknown): string[] {
  try {
    assertObjectJsonSchema(parameters)
  } catch {
    return []
  }
  return validateJsonSchemaValue(parameters, args, '')
}

const textOf = (content: unknown) => (Array.isArray(content) ? content as Array<{ type?: string, text?: string }> : []).filter(part => part.type === 'text').map(part => part.text ?? '').join('')
/**
 * A note to the main agent (a reminder): a user message that says it comes from this plugin, so nothing reads it as the
 * user's words (the memory plugin's extractor, the history). dsh's types list only its own source kinds; cast here once.
 */
const isReplacement = (event: object) =>
  'surfaceOp' in event && (event as { surfaceOp?: unknown }).surfaceOp !== undefined && (event as { surfaceOp?: unknown }).surfaceOp !== 'append'
const userNote = (text: string) => createUserMessage({ source: { kind: name } as unknown as MessageSource, content: [{ type: 'text', text }] })

function humanRequestsOfMessage(message: { content?: unknown, source?: unknown }): string[] {
  const text = textOf(message.content)
  if (classifyMainUserMessage(message.source, text) !== 'human') return []
  return requestsIn(text).map(request => request.id)
}

/**
 * Resolves the trusted verbatim user-authored text for `requestId`, requiring validated `humanSpans`
 * (from lifted Viva provenance, unlifted wire provenance, or typed human steer metadata) with NO fallback
 * to raw `matched.words` so inline attachments or carried history can never authorize `triage`.
 */
function verbatimHumanWordsForRequest(
  entries: ReadonlyArray<{ text: string, source: unknown }>,
  requestId: string,
): string | null {
  for (const entry of entries) {
    if (classifyMainUserMessage(entry.source, entry.text) !== 'human') continue
    const unlifted = parseProvenanceHeader(entry.text)
    const payload = unlifted ? unlifted.payload : stripLeadingProvenanceHeader(entry.text)
    const parsedReqs = requestsIn(payload)
    const matched = parsedReqs.find(req => req.id === requestId)
    if (!matched) continue

    if (unlifted) {
      return unlifted.provenance.humanSpans
        ? extractHumanSpans(payload, unlifted.provenance.humanSpans)
        : null
    }
    const lifted = readLiftedProvenance(entry.source, payload.length)
    if (lifted?.humanSpans) {
      return extractHumanSpans(payload, lifted.humanSpans)
    }
    if (entry.source && typeof entry.source === 'object' && 'humanSpans' in entry.source) {
      const steerSpans = validateHumanSpans((entry.source as { humanSpans?: unknown }).humanSpans, payload.length)
      if (steerSpans) return extractHumanSpans(payload, steerSpans)
    }
    return null
  }
  return null
}

function inboxHumanRequestIds(agent: Agent): string[] {
  const ids: string[] = []
  for (const message of agent.inbox.nextStep as readonly UserMessage[]) {
    ids.push(...humanRequestsOfMessage(message))
  }
  return ids
}

const NEXT = {
  failed: '有动作没有办成（见 receipts），请在下一步如实告诉用户哪件事没办成、原因和可以怎么做。',
  answering: '请在下一步回答这个请求。',
  asking: '请在下一步把问题问出来，然后结束。',
  acting: '请在下一步按用户独立目标调用已获批的工具（同一提议只执行一次，不重复创建），然后用一句话告诉用户结果。',
  continuing: '已交接，界面会显示任务卡片；继续把仍在进行的回答说完，在结尾用一句话提一下这件事已经交给后台，只说一次。',
  inboxContinuing: '已交接，界面会显示任务卡片（notice 尚未发出）；下一步请处理刚收到的用户插话（若插话是补充或变更刚启动任务的要求，直接对其提交 message 原地转向，无需先 stop 重开）。',
  reportContinuing: '已交接，界面会显示任务卡片（notice 尚未发出，与 commit_route 同一步的正文也不会显示）；请在下一步把【后台任务结束】的结果汇报给用户，并在结尾用一句话提一下这件事已经交给后台，只说一次。',
  reportReminder: '（与 commit_route 同一步的正文不会显示；本轮还有【后台任务结束】尚未向用户汇报，请一并转达任务结果。）',
  handed: '已交接，界面已显示你的 notice 和任务卡片；结束本轮，不要等待任务结果。',
  tell: '已交接；请在下一步用一句话告诉用户交给了哪个任务、去做什么，然后结束，不要等待任务结果。',
  unanswered: '提交已发出，但应用没有确认结果，可能已经办了：不要再为它提交 commit_route；请在下一步告诉用户这件事已提交、结果待确认，可以稍后在后台任务里查看。',
} as const

export function apply(ctx: Context, config: { prefix: string, suffix?: string, unattendedPrefix?: string, subagentPrefix?: string }) {
  // ── State: which sessions are main, per-Agent bound role (idempotent per instance), turn ledgers, and grants.
  type BoundAgentRole = 'main' | HostWorkerRole | 'subagent'
  const mains = new Set<string>()
  const boundRole = new WeakMap<Agent, BoundAgentRole>()
  const ledgers = new Map<string, Ledger>()
  const grants = new Map<string, TurnGrants>()
  /** The requests of each main session's turn that have had their note of recent tasks (lib/recent-tasks.ts). */
  const noted = new Map<string, ReadonlySet<string>>()
  const ledgerOf = (id: string) => ledgers.get(id) ?? EMPTY_LEDGER
  const update = (id: string, change: (ledger: Ledger) => Ledger) => { const next = change(ledgerOf(id)); ledgers.set(id, next); return next }

  function rollback(disposers: readonly (() => void)[]) {
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        disposers[i]!()
      } catch {
        // Best-effort rollback of partial scoped registrations.
      }
    }
  }

  type AgentSystemPrompt = {
    section: (spec: { name: string, order: number, text: string }) => () => void
    getSectionOrder: (name: 'DEPLOYMENT_PERSONA_PREFIX' | 'DEPLOYMENT_PERSONA_SUFFIX') => number
  }

  function agentSystemPromptOf(agent: Agent): AgentSystemPrompt | null {
    const sp = (agent.ctx as { systemPrompt?: Partial<AgentSystemPrompt> }).systemPrompt
    return sp && typeof sp.section === 'function' ? sp as AgentSystemPrompt : null
  }

  function muteSections(agent: Agent, names: readonly string[], disposers: Array<() => void>) {
    const sp = agentSystemPromptOf(agent)
    if (!sp) return
    for (const sectionName of names) {
      const dispose = sp.section({ name: sectionName, order: 0, text: '' })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  }

  function installPersona(agent: Agent, prefix: string, suffix: string, disposers: Array<() => void>) {
    const sp = agentSystemPromptOf(agent)
    if (!sp || typeof sp.getSectionOrder !== 'function') return
    const offPrefix = sp.section({
      name: PERSONA_PREFIX_SECTION,
      order: sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: prefix,
    })
    if (typeof offPrefix === 'function') disposers.push(offPrefix)
    const offSuffix = sp.section({
      name: PERSONA_SUFFIX_SECTION,
      order: sp.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
      text: suffix,
    })
    if (typeof offSuffix === 'function') disposers.push(offSuffix)
  }

  // ── Role: each Agent instance is narrowed at most once (idempotent per instance); role rules take effect on DSH restart.
  function narrow(agent: Agent) {
    if (!mains.has(String(agent.session.id)) || boundRole.get(agent) === 'main') return
    const disposers: Array<() => void> = []
    try {
      const offRestrict = agent.ctx.tools.restrict({ allow: MAIN_SCOPE.filter(tool => tool !== ROUTE_TOOL && ctx.tools.get(tool)) })
      if (typeof offRestrict === 'function') disposers.push(offRestrict)
      // Keep declarations stable across steps: DSH journals each tool addition/removal.
      // Scope only the usage precondition to main. Preserve native execution and origin.
      for (const name of PEEK_TOOLS) {
        const tool = agent.ctx.tools.get(name, agent)
        if (!tool) continue
        disposers.push(agent.ctx.tools.register({
          ...tool, origin: tool, description: `仅限本次 commit_route 批准 reply 后。 ${tool.description}`,
        }))
      }
      if (!agent.ctx.tools.get(ROUTE_TOOL, agent)) {
        const offRoute = agent.ctx.tools.register(routeTool())
        if (typeof offRoute === 'function') disposers.push(offRoute)
      }
      muteSections(agent, MAIN_MUTED_SECTIONS, disposers)
      installPersona(agent, config.prefix, config.suffix ?? '', disposers)
      enableMainToolBudgets(agent, notice => {
        ctx.vivaHost.notifyBudget(notice as unknown as Readonly<Record<string, unknown>>)
      })
      boundRole.set(agent, 'main')
    } catch (error) {
      rollback(disposers)
      throw error
    }
  }

  function narrowWorker(agent: Agent, role: HostWorkerRole): boolean {
    const sid = String(agent.session.id)
    if (mains.has(sid)) return false
    const existing = boundRole.get(agent)
    if (existing === role) return true
    if (existing !== undefined) return false
    const disposers: Array<() => void> = []
    try {
      const rawDeny = role === 'unattended'
        ? [...WORKER_DENIED_TOOLS, ...UNATTENDED_EXTRA_DENIED_TOOLS]
        : [...WORKER_DENIED_TOOLS]
      const deny = rawDeny.filter(tool => Boolean(ctx.tools.get(tool)))
      if (deny.length > 0) {
        const offRestrict = agent.ctx.tools.restrict({ deny })
        if (typeof offRestrict === 'function') disposers.push(offRestrict)
      }
      muteSections(agent, role === 'unattended' ? UNATTENDED_MUTED_SECTIONS : WORKER_MUTED_SECTIONS, disposers)
      if (role === 'unattended' && config.unattendedPrefix) {
        installPersona(agent, config.unattendedPrefix, '', disposers)
      }
      boundRole.set(agent, role)
      return true
    } catch (error) {
      rollback(disposers)
      throw error
    }
  }

  // A sub-agent gets read-only lookups only (shared/subagent-tools.ts) plus muted execution sections and aligned persona.
  const narrowSubagent = (agent: Agent) => {
    if (agent.session.header.origin !== 'subagent' || boundRole.get(agent) === 'subagent') return
    const disposers: Array<() => void> = []
    try {
      const allow = SUBAGENT_TOOLS.filter(tool => Boolean(ctx.tools.get(tool)))
      const offRestrict = agent.ctx.tools.restrict({ allow })
      if (typeof offRestrict === 'function') disposers.push(offRestrict)
      muteSections(agent, MAIN_MUTED_SECTIONS, disposers)
      if (config.subagentPrefix) {
        const sp = agentSystemPromptOf(agent)
        if (sp && typeof sp.getSectionOrder === 'function') {
          try {
            const offPrefix = sp.section({
              name: PERSONA_PREFIX_SECTION,
              order: sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
              text: config.subagentPrefix,
            })
            if (typeof offPrefix === 'function') disposers.push(offPrefix)
          } catch (err) {
            // Preserve custom `composition.persona` when a subagent explicitly registered its own prefix.
            const msg = err instanceof Error ? err.message : String(err)
            if (!msg.includes('already registered')) throw err
          }
        }
      }
      boundRole.set(agent, 'subagent')
    } catch (error) {
      rollback(disposers)
      throw error
    }
  }
  const runtimePool = createRuntimeModelPool(ctx, {
    isMainSession: sessionId => mains.has(sessionId),
  })
  ctx.on('agent/created', ({ agent }) => { narrow(agent); narrowSubagent(agent); return undefined })

  ctx.effect(() => {
    const offHandlers = ctx.vivaHost.registerRoutingHandlers({
      onBind: (sessionId) => {
        mains.add(sessionId)
        runtimePool.noteMainBound(sessionId)
        const agent = ctx.agents.get(SessionId(sessionId))
        if (agent) narrow(agent)
        return Boolean(agent && boundRole.get(agent) === 'main')
      },
      isBound: (agent) => mains.has(String(agent.session.id)) && boundRole.get(agent) === 'main',
      onBindWorker: (sessionId, role) => {
        const agent = ctx.agents.get(SessionId(sessionId))
        if (!agent) return false
        return narrowWorker(agent, role)
      },
      isWorkerBound: (agent, role) => !mains.has(String(agent.session.id)) && boundRole.get(agent) === role,
      onUnbind: (sessionId) => {
        mains.delete(sessionId)
        ledgers.delete(sessionId)
        grants.delete(sessionId)
        noted.delete(sessionId)
      },
      onForeground: (sessionId) => {
        runtimePool.setForegroundSession(sessionId)
      },
      onRouteTask: (request) => runtimePool.routeTaskSession(request),
    })
    const offGate = ctx.vivaHost.setStreamGate(
      (sessionId, step) => !mains.has(sessionId) || mayShow(ledgerOf(sessionId), step),
      sessionId => { if (mains.has(sessionId)) update(sessionId, settleSpoken) },
    )
    return () => {
      offHandlers()
      offGate()
    }
  }, 'viva-routing.host')

  // ── Ledger: queued next-step steering registers unseen; user/message marks seen; reports hold the turn open to speak.
  ctx.on('session/event', (session, event) => {
    const id = String(session.id)
    if (!mains.has(id) || isReplacement(event)) return
    if (event.type === 'agent/inbox/spliced') {
      const splice = event.data as { target?: unknown, inserted?: readonly { content?: unknown, source?: unknown }[] }
      if (splice.target === 'next-step' && Array.isArray(splice.inserted)) {
        for (const msg of splice.inserted) {
          for (const requestId of humanRequestsOfMessage(msg)) update(id, ledger => enqueue(ledger, requestId))
        }
      }
      return
    }
    if (event.type !== 'user/message') return
    const data = event.data as { content?: unknown, source?: unknown }
    const text = textOf(data.content)
    const kind = classifyMainUserMessage(data.source, text)
    if (kind === 'report') {
      update(id, admitReport)
      return
    }
    if (kind !== 'human') return
    for (const request of requestsIn(text)) update(id, ledger => register(ledger, request.id))
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const id = String(agent.session.id)
    if (!mains.has(id)) return
    for (const requestId of humanRequestsOfMessage(message as { content?: unknown, source?: unknown })) {
      update(id, ledger => dequeue(ledger, requestId))
    }
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    const id = String(payload.agent.session.id)
    if (mains.has(id)) update(id, ledger => atStep(ledger, payload.step))
    const decision = await next()
    if (!mains.has(id) || decision.kind === 'reject' || payload.signal.aborted) return decision
    // Requests coming into this step (the turn's first, or words said while it runs): inject current `<work-list>`
    // plus any fallback `<recent-tasks>` not present in `<work-list>`, once per request.
    const classified = decision.messages.map(message => {
      const text = textOf(message.content)
      return { kind: classifyMainUserMessage(message.source, text), text }
    })
    const incoming = classified.filter(item => item.kind !== 'other').map(item => item.text)
    const proposed = classified.filter(item => item.kind === 'human').flatMap(item => requestsIn(item.text).map(request => request.id))
    const currentIds = [...Object.keys(ledgerOf(id).requests), ...proposed]
    const prevNoted = noted.get(id) ?? new Set()
    const fresh = new Set(currentIds.filter(reqId => !prevNoted.has(reqId)))
    if (!fresh.size) return decision
    noted.set(id, new Set([...prevNoted, ...fresh]))
    const allSaid = withIncoming(userTexts(payload.agent), incoming)
    const saidBefore = allSaid.filter(text =>
      stripLeadingProvenanceHeader(text).startsWith(REPORT_HEAD)
      || !requestsIn(text).some(request => fresh.has(request.id)))
    const recent = recentTasks(saidBefore)
    const justReportedIds = new Set(recent.filter(item => item.ago === 0).map(item => item.taskId))
    const workListSnapshot = typeof ctx.vivaHost.readWorkList === 'function'
      ? await ctx.vivaHost.readWorkList(id, payload.signal)
      : { now: Date.now(), items: [] }
    if (payload.signal.aborted) return decision
    const workListText = renderWorkList(workListSnapshot.items, { now: workListSnapshot.now, justReportedIds })
    const shortIds = assignShortTaskIds(workListSnapshot.items.map(item => item.taskId))
    const renderedInWorkList = new Set<string>()
    if (workListText) {
      for (const [taskId, shortId] of shortIds) {
        if (workListText.includes(`\n- [${shortId}] `)) renderedInWorkList.add(taskId)
      }
    }
    const fallbackRecentText = recentNote(recent.filter(item => !renderedInWorkList.has(item.taskId)))
    const combinedNote = [workListText, fallbackRecentText].filter(Boolean).join('\n')
    return combinedNote ? { ...decision, messages: [...decision.messages, userNote(combinedNote)] } : decision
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
  })

  // ── Tools: the policy decides every call of the main agent before dsh asks the user to approve it (a call outside
  // the scope still reaches approval by its name); grant-consuming calls validate their schema before deducting grants
  // or triggering an approval card so malformed arguments neither burn a one-shot grant nor prompt the user first.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const id = String(exec.agent?.session.id ?? '')
    if (!mains.has(id)) return next()
    const currentGrants = grants.get(id) ?? INITIAL_TURN_GRANTS
    const currentLedger = ledgerOf(id)
    const decision = admit(currentGrants, exec.name, {
      hasPending: hasPendingRequest(currentLedger),
      reportOnly: currentLedger.reportPending && !hasHumanRequest(currentLedger),
    })
    if (!decision.allowed) return { kind: 'deny', reason: decision.reason ?? '' }
    if (decision.state !== currentGrants) {
      const tool = exec.definition
      if (!tool) return next()
      const violations = preExecuteSchemaViolations(tool.parameters, exec.arguments)
      if (!violations.length) {
        const violation = scheduleViolation(exec.name, exec.arguments)
        if (violation) violations.push(violation)
      }
      if (violations.length > 0) {
        return {
          kind: 'deny',
          reason: `invalid arguments: ${violations.join('; ')}`,
          info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
        }
      }
      grants.set(id, decision.state)
    }
    return next()
  }, { prepend: true })

  ctx.on('tools/execute', async (exec, next) => {
    const id = String(exec.agent?.session.id ?? '')
    if (mains.has(id) && !isMemoryTool(exec.name)) {
      const layer = layerOf(exec.name)
      return executeToolCall(exec, next, { declared: exec.definition?.timeoutMs,
        mutates: layer === 'app-change' || layer === 'route', cooperativeReceipt: exec.name === ROUTE_TOOL })
    }
    const result = await next()
    const code = (result as { isError?: boolean, error?: { info?: { code?: unknown } } } | null)?.error?.info?.code
    if (result?.isError && exec.agent && exec.name === 'read_image' && code === 'MODEL_DOES_NOT_SUPPORT_IMAGES' && !mains.has(id)) {
      const switched = await runtimePool.upgradeToImageModel(exec.agent).catch(() => null)
      if (switched) {
        const deferContext = (exec as unknown as { deferContext?: (msg: ReturnType<typeof userNote>) => void }).deferContext
        deferContext?.call(exec, userNote(`【读图模型已切换】已自动切换至支持读图的模型 ${switched.model}，请立即重新调用 read_image 读取该图片。`))
      }
    }
    return result
  })

  /** commit_route, registered on each main agent: narrow structural normalization runs before DSH schema checks, then the app decides it. */
  const routeTool = (): ToolDefinition => {
    const defined = defineTool({
      name: ROUTE_TOOL, timeoutMs: LONG_TOOL_TIMEOUT_MS, description: COMMIT_DESCRIPTION, parameters: COMMIT_PARAMETERS,
      output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      execute: async (args, exec) => {
        if (!exec.agent) throw new Error('missing agent')
        const id = String(exec.agent.session.id), requestId = String(args.requestId)
        const initialLedger = ledgerOf(id)
        if (initialLedger.reportPending && !hasHumanRequest(initialLedger)) {
          throw new Error('当前是后台任务结果汇报轮，没有待路由的用户【请求 ID】，无需调用 commit_route；请直接用一两句话向用户汇报任务结果')
        }
        const plan = { goals: args.goals, actions: args.actions }
        const preParsed = parsePlan(plan)
        if ('plan' in preParsed) {
          const triageActions = preParsed.plan.actions.filter(action => action.kind === 'triage')
          if (triageActions.length > 0) {
            const inboxEntries = (exec.agent.inbox.nextStep as readonly UserMessage[]).map(msg => ({
              text: textOf(msg.content),
              source: msg.source as unknown,
            }))
            const historyEntries = routingModelHistory(exec.agent.session).userMessages
            const sourceWords = verbatimHumanWordsForRequest([...historyEntries, ...inboxEntries], requestId)
            if (sourceWords === null) {
              throw new Error(`找不到请求 ${requestId} 的本轮用户原话，无法执行 triage`)
            }
            for (const triage of triageActions) {
              if (!verifyTriageQuote(sourceWords, triage.quote)) {
                throw new Error(`triage 的 quote「${triage.quote}」未逐字出现在本轮用户原话中；只有用户本轮明确表达冷却（如「可以了」「先放放」）或归档（如「不要了」「关掉」）某任务时才能提交 triage`)
              }
            }
          }
        }
        const decided = await ctx.vivaHost.decideRoute(id, requestId, plan, exec.signal)
        // Sent and not answered: the host may have taken it, so it is not routed again; the agent says it is unconfirmed.
        if (decided.accepted === 'unanswered') {
          update(id, l => decide(l, requestId, 'answering'))
          return { text: JSON.stringify({ accepted: 'unknown', requestId, reason: decided.reason, next: NEXT.unanswered }) }
        }
        if (!decided.accepted) {
          const suffix = ledgerOf(id).reportPending ? '（【后台任务结束】不是用户请求，无需为它调用 commit_route；若没有其他待路由请求，请直接向用户汇报任务结果）' : ''
          throw new Error(`${decided.reason}${suffix}`)
        }
        // Sync any interjections currently waiting in `inbox.nextStep` so `hasOpenWork` never misses a mid-RPC steer.
        for (const queuedId of inboxHumanRequestIds(exec.agent)) update(id, l => enqueue(l, queuedId))
        const kinds = decided.receipts.map(receipt => receipt.kind)
        grants.set(id, grantPlan(grants.get(id) ?? INITIAL_TURN_GRANTS, plan))
        const failed = decided.receipts.some(receipt => !receipt.ok)
        const planned = statusOfPlan(kinds, failed)
        const notice = typeof args.notice === 'string' ? args.notice.trim().slice(0, MAX_NOTICE_CHARS) : ''
        const afterPlanned = decide(ledgerOf(id), requestId, planned)
        const ends = planned === 'handed' && !hasOpenWork(afterPlanned)
        const told = ends && notice !== '' && ctx.vivaHost.announce(id, notice, requestId)
        const status = ends && !told ? 'answering' : planned
        const ledger = update(id, l => decide(l, requestId, status))
        if (!hasOpenWork(ledger)) exec.concludeTurn()
        const acceptedAppOps = 'plan' in preParsed
          ? [...new Set(
              preParsed.plan.actions.flatMap((action, index) =>
                action.kind === 'app_action' && decided.receipts[index]?.ok === true ? [action.operation] : [],
              ),
            )]
          : []
        const baseNext = failed ? NEXT.failed
          : status === 'answering' && planned === 'handed' ? NEXT.tell
            : status === 'answering' && acceptedAppOps.length > 0
              ? `请在下一步按用户独立目标执行已获批的操作（${acceptedAppOps.join('、')}；同一提议只执行一次，不重复创建），再一并回答这个请求。`
              : status === 'answering' || status === 'asking' || status === 'acting' ? NEXT[status]
                : hasOpenWork(ledger)
                  ? (ledger.reportPending && !hasSpeakingRequest(ledger)
                    ? NEXT.reportContinuing
                    : !hasSpeakingRequest(ledger)
                      ? NEXT.inboxContinuing
                      : NEXT.continuing)
                  : NEXT.handed
        const next = ledger.reportPending && baseNext !== NEXT.reportContinuing ? `${baseNext}${NEXT.reportReminder}` : baseNext
        return { text: JSON.stringify({ accepted: true, requestId, receipts: decided.receipts, next }) }
      },
    })
    return {
      ...defined,
      execute: (args, exec) => defined.execute(normalizeCommitRouteArgs(args), exec),
    }
  }

  // ── End of a turn: nothing undecided is passed over while reminders are left.
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const id = String(agent.session.id)
    if (!mains.has(id) || signal.aborted) return
    const plan = repairs(ledgerOf(id), MAX_REPAIRS)
    ledgers.set(id, plan.ledger)
    if (plan.retry.length) agent.steer(userNote(`【路由补交】以下请求还没有提交 commit_route：${plan.retry.join('、')}。先逐个提交有效路由再结束；不得直接用正文代替。`))
  })
}
