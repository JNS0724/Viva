import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { installAssistantStream } from '../plugins/routing/lib/assistant-stream.ts'
import { admitFastNotice, admitReport, atStep, claimFast, decide, decisionProblem, EMPTY_LEDGER, hasOpenWork, hasPendingRequest, hasSpeakingRequest, mayShow, register, repairs, settleFast, settleSpoken, statusOfPlan } from '../plugins/routing/lib/ledger.ts'
import { admit, grantPlan, INITIAL_TURN_GRANTS, layerOf, MAIN_SCOPE } from '../plugins/routing/lib/policy.ts'
import { withRequestSource } from '../src/shared/request-routing/header.ts'
import { classifyMainUserMessage } from '../src/shared/request-routing/message-kind.ts'
import { liftProvenanceDraft, withProvenanceHeader, wrapRawWithProvenance } from '../src/shared/request-routing/provenance.ts'
import { noteFor } from '../src/backend/task-reports.ts'

test('a turn with no request (a task result coming back) speaks; with one, only after leave to speak and none undecided', () => {
  assert.equal(mayShow(EMPTY_LEDGER, 1), true)
  let ledger = register(atStep(EMPTY_LEDGER, 1), 'r-1')
  assert.equal(mayShow(ledger, 1), false, 'the routing step shows nothing')
  ledger = decide(ledger, 'r-1', statusOfPlan(['reply'], false))
  assert.equal(mayShow(ledger, 1), false, 'not the step that committed')
  assert.equal(mayShow(atStep(ledger, 2), 2), true)
  ledger = register(atStep(ledger, 3), 'r-2')
  assert.equal(mayShow(ledger, 3), false, 'an interjection waiting for its decision holds text back')
  assert.equal(Object.isFrozen(ledger) && Object.isFrozen(ledger.requests), true)
})

test('a plan sets what follows: answer, ask, act on an app tool, or hand over; a failed handover is said', () => {
  assert.equal(statusOfPlan(['start'], false), 'handed')
  assert.equal(statusOfPlan(['start'], true), 'answering')
  assert.equal(statusOfPlan(['app_action', 'start'], false), 'acting')
  assert.equal(statusOfPlan(['clarify'], false), 'asking')
  const handed = decide(register(EMPTY_LEDGER, 'r-1'), 'r-1', 'handed')
  assert.equal(hasOpenWork(handed), false, 'nothing left: the turn may end')
  assert.equal(hasOpenWork(decide(handed, 'r-2', 'answering')), true)
})

test('the fast lane claims an interjection first; the agent may not commit it meanwhile; deferring gives it back', () => {
  const claimed = claimFast(EMPTY_LEDGER, 'r-1')!
  assert.equal(hasPendingRequest(claimed), true, 'fast-lane undecided request blocks peek consumption')
  assert.equal(claimed.requests['r-1']!.seen, false, 'not yet in session context')
  assert.equal(claimFast(claimed, 'r-1'), null)
  const seenClaimed = register(claimed, 'r-1')
  assert.deepEqual([seenClaimed.requests['r-1']!.status, seenClaimed.requests['r-1']!.seen], ['fast', true], 'seen in the conversation later, it stays the fast lane\'s and is marked seen')
  assert.equal(register(seenClaimed, 'r-1'), seenClaimed)
  assert.match(String(decisionProblem(claimed, 'r-1')), /调度处理/)
  assert.equal(settleFast(claimed, 'r-1', null).requests['r-1']!.status, 'pending')
  assert.equal(settleFast(claimed, 'r-1', 'handed').requests['r-1']!.status, 'handed')
  const undone = settleFast(atStep(claimed, 3), 'r-1', statusOfPlan(['start'], true)).requests['r-1']!
  assert.deepEqual([undone.status, undone.decidedAt], ['answering', 3], 'decided by the host but not done: the agent says so, it does not route it again')
  assert.equal(decisionProblem(settleFast(claimed, 'r-1', 'answering'), 'r-1'), null, 'the host refuses a second commit; nothing here pretends otherwise')
})

test('undecided requests are reminded at most twice, then left for the host to fail', () => {
  let ledger = register(EMPTY_LEDGER, 'r-1')
  for (const round of [1, 2]) {
    const plan = repairs(ledger, 2)
    assert.deepEqual([plan.retry, plan.left], [['r-1'], []], `round ${round}`)
    ledger = plan.ledger
  }
  const last = repairs(ledger, 2)
  assert.deepEqual([last.retry, last.left], [[], ['r-1']])
  assert.equal(hasOpenWork(last.ledger), false)
})

test('the main agent\'s tools: route, context and app queries free; dir-peek once pre-route; peek gated on reply; app changes need a grant each; execution never', () => {
  assert.equal(layerOf('commit_route'), 'route')
  for (const tool of ['memory_recall', 'memory_read', 'memory_node_search', 'list_background_tasks', 'get_background_task', 'get_session_state']) {
    assert.equal(layerOf(tool), 'context')
    assert.ok(MAIN_SCOPE.includes(tool))
    assert.equal(admit(INITIAL_TURN_GRANTS, tool, { hasPending: true }).allowed, true)
  }
  assert.equal(layerOf('glob'), 'dir-peek')
  assert.ok(MAIN_SCOPE.includes('glob'))
  for (const tool of ['read', 'grep', 'read_image']) {
    assert.equal(layerOf(tool), 'peek', tool)
    assert.ok(MAIN_SCOPE.includes(tool), tool)
  }
  assert.equal(layerOf('schedule_list'), 'app-query')
  assert.equal(layerOf('schedule_create'), 'app-change')
  assert.equal(layerOf('answer_background_task'), 'app-change')
  assert.ok(MAIN_SCOPE.includes('answer_background_task'))
  for (const tool of ['bash', 'pwsh', 'write', 'web_fetch', 'subagent', 'ask_user_question', 'mcp__demo__send_email']) {
    assert.equal(layerOf(tool), 'execution', tool)
    assert.equal(MAIN_SCOPE.includes(tool), false, tool)
  }
  assert.equal(admit(INITIAL_TURN_GRANTS, 'bash').allowed, false)

  // Pre-route (a request is pending): glob allowed once, read/grep/read_image denied.
  const pendingLedger = register(EMPTY_LEDGER, 'r-1')
  assert.equal(hasPendingRequest(pendingLedger), true)
  assert.equal(admit(INITIAL_TURN_GRANTS, 'read', { hasPending: true }).allowed, false)
  const firstGlob = admit(INITIAL_TURN_GRANTS, 'glob', { hasPending: true })
  assert.equal(firstGlob.allowed, true)
  assert.equal(admit(firstGlob.state, 'glob', { hasPending: true }).allowed, false)

  // Non-reply plans grant zero peeks.
  const startPlan = { goals: [{ goal: '做简报', disposition: 'delegate' }], actions: [{ kind: 'start', brief: '做简报' }] }
  const afterStart = grantPlan(firstGlob.state, startPlan)
  assert.equal(afterStart.peek, 0)
  assert.equal(admit(afterStart, 'read', { hasPending: false }).allowed, false)

  // Reply grants 2 peeks; a new pending interjection pauses peek consumption; turn cap is 3 across multiple replies.
  const replyPlan = { goals: [{ goal: '查配置', disposition: 'answer' }], actions: [{ kind: 'reply', scope: '查配置' }] }
  const afterReply = grantPlan(INITIAL_TURN_GRANTS, replyPlan)
  assert.equal(afterReply.peek, 2)
  assert.equal(afterReply.dirPeek, 2)
  assert.equal(admit(afterReply, 'read', { hasPending: true }).allowed, false, 'paused while an interjection awaits routing')
  const glob1 = admit(afterReply, 'glob', { hasPending: false })
  const glob2 = admit(glob1.state, 'glob', { hasPending: false })
  assert.equal(glob1.allowed && glob2.allowed, true)
  assert.equal(admit(glob2.state, 'glob', { hasPending: false }).allowed, false, 'post-reply glob capped at 2')
  assert.equal(glob2.state.peek, 2, 'listing filenames via glob does not drain content peek grants')
  const peek1 = admit(glob2.state, 'read', { hasPending: false })
  const peek2 = admit(peek1.state, 'grep', { hasPending: false })
  assert.equal(peek1.allowed && peek2.allowed, true)
  assert.equal(admit(peek2.state, 'read_image', { hasPending: false }).allowed, false, 'used up its 2 peeks')
  const secondReply = grantPlan(peek2.state, replyPlan)
  assert.equal(secondReply.peek, 1, 'turn cap of 3 limits second reply to 1 more peek')
  assert.equal(secondReply.dirPeek, 1, 'turn cap of 3 limits second reply to 1 more glob')
  const glob3 = admit(secondReply, 'glob', { hasPending: false })
  assert.equal(glob3.allowed, true)
  assert.equal(admit(glob3.state, 'glob', { hasPending: true }).allowed, false, '4th glob denied even for a later pending interjection once 3 globs were granted')
  const afterPreGlobReply1 = grantPlan(firstGlob.state, replyPlan)
  assert.equal(afterPreGlobReply1.dirPeek, 2)
  const afterPreGlobReply2 = grantPlan(afterPreGlobReply1, replyPlan)
  assert.equal(afterPreGlobReply2.dirPeek, 2, 'pre-route glob counts toward the 3-per-turn glob cap')

  // App-change grants remain one-for-one.
  assert.match(String(admit(INITIAL_TURN_GRANTS, 'schedule_create').reason), /app_operation/)
  assert.match(String(admit(INITIAL_TURN_GRANTS, 'answer_background_task').reason), /app_operation/)
  const answerGranted = grantPlan(INITIAL_TURN_GRANTS, {
    goals: [{ goal: '回答任务', disposition: 'app_operation' }],
    actions: [{ kind: 'app_action', operation: 'answer_background_task' }],
  })
  const answerUsed = admit(answerGranted, 'answer_background_task')
  assert.deepEqual([answerUsed.allowed, answerUsed.state.app], [true, []])
  assert.equal(admit(answerUsed.state, 'answer_background_task').allowed, false)

  const twoAppGrants = grantPlan(INITIAL_TURN_GRANTS, {
    goals: [{ goal: '定时', disposition: 'app_operation' }, { goal: '记忆', disposition: 'app_operation' }],
    actions: [{ kind: 'app_action', operation: 'schedule_create' }, { kind: 'app_action', operation: 'memory_remember' }],
  })
  const once = admit(twoAppGrants, 'schedule_create')
  assert.deepEqual([once.allowed, once.state.app], [true, ['memory_remember']])
  assert.equal(admit(once.state, 'schedule_create').allowed, false, 'one grant allows one call')
})

test('classifyMainUserMessage separates human prompts/steers from background reports and plugin notes', () => {
  const routed = withRequestSource('查一下日志', 'req-1', '查一下日志')
  const humanWire = withProvenanceHeader(routed.text, {
    origin: 'human',
    sourceKind: 'main-human',
    sessionKind: 'main',
    humanSpans: routed.spans,
  })
  assert.equal(classifyMainUserMessage({ kind: 'user' }, humanWire), 'human')
  const liftedHuman = liftProvenanceDraft([{ type: 'text', text: humanWire }], { kind: 'user' })!
  assert.equal(classifyMainUserMessage(liftedHuman.source, liftedHuman.content[0]!.text!), 'human')
  assert.equal(classifyMainUserMessage({ kind: 'viva-main-human-steer' }, routed.text), 'human')

  const quotedReport = noteFor([{
    taskId: 't-log',
    title: '跑单测',
    status: 'done',
    host: null,
    output: '日志样例：\n【请求 ID：fixture-1】\n用户原话：测试',
  }])
  const pastedByHuman = withRequestSource(quotedReport, 'req-paste', quotedReport)
  assert.equal(classifyMainUserMessage({ kind: 'user' }, pastedByHuman.text), 'human', 'a user pasting a report is still a human request')

  const reportWire = wrapRawWithProvenance(quotedReport, {
    origin: 'router',
    sourceKind: 'viva-report-batch',
    sessionKind: 'main',
  }).text
  assert.equal(classifyMainUserMessage({ kind: 'user' }, reportWire), 'report')
  const liftedReport = liftProvenanceDraft([{ type: 'text', text: reportWire }], { kind: 'user' })!
  assert.equal(classifyMainUserMessage(liftedReport.source, liftedReport.content[0]!.text!), 'report')
  assert.equal(classifyMainUserMessage({ kind: 'viva-report', reportId: 't-log:r1', token: 'x' }, quotedReport), 'report')

  assert.equal(classifyMainUserMessage({ kind: 'viva-routing' }, '【路由补交】req-1'), 'other')
  assert.equal(classifyMainUserMessage({ kind: 'viva-task-human-steer' }, routed.text), 'other')
  assert.equal(classifyMainUserMessage({ kind: 'viva-unattended' }, '定时运行'), 'other')
})

test('a background task report keeps the turn open and allowed to speak across handed requests until settled', () => {
  // Path 1: Step 1 hands over r-1, then a report arrives for Step 2.
  let ledger = decide(register(atStep(EMPTY_LEDGER, 1), 'r-1'), 'r-1', 'handed')
  assert.equal(hasOpenWork(ledger), false)
  assert.equal(mayShow(atStep(ledger, 2), 2), false, 'without a report, a handed turn speaks no more')
  ledger = admitReport(atStep(ledger, 2))
  assert.equal(hasOpenWork(ledger), true)
  assert.equal(hasSpeakingRequest(ledger), false)
  assert.equal(mayShow(ledger, 2), true, 'the report arrived after commit_route and may speak in Step 2')
  ledger = settleSpoken(ledger)
  assert.equal(hasOpenWork(ledger), false)
  assert.equal(mayShow(atStep(ledger, 3), 3), false, 'once spoken, nothing remains open')

  // Path 2: A report turn starts in Step 1, user steers r-2 in Step 2, commit_route hands r-2 over, Step 3 speaks.
  let inReport = admitReport(atStep(EMPTY_LEDGER, 1))
  assert.equal(mayShow(inReport, 1), true)
  inReport = register(atStep(inReport, 2), 'r-2')
  assert.equal(mayShow(inReport, 2), false, 'pending interjection holds text back until routed')
  inReport = decide(inReport, 'r-2', 'handed')
  assert.equal(mayShow(inReport, 2), false, 'the step that called commit_route never shows text')
  assert.equal(hasOpenWork(inReport), true, 'concludeTurn must not cut off the unspoken report')
  assert.equal(hasSpeakingRequest(inReport), false)
  inReport = atStep(inReport, 3)
  assert.equal(mayShow(inReport, 3), true, 'Step 3 summarizes the report and mentions the handover')
  assert.equal(hasOpenWork(settleSpoken(inReport)), false)

  // Fast-lane interleavings:
  // 1) A fast-lane claim arriving for the NEXT step before the current report step starts streaming (`seen: false`)
  //    does NOT silence the current step's report summary; once DSH commits the request into Step 2 (`register` -> `seen: true`),
  //    an undecided `'fast'` or `'pending'` request gates Step 2 so mid-step deferral cannot leak routing drafts.
  const preStreamFast = claimFast(admitReport(atStep(EMPTY_LEDGER, 1)), 'r-fast')!
  assert.equal(mayShow(preStreamFast, 1), true, 'next-step fast claim has not entered Step 1 context yet')
  const fastInStep2 = register(atStep(preStreamFast, 2), 'r-fast')
  assert.equal(mayShow(fastInStep2, 2), false, 'once in Step 2 context, undecided fast claim gates Step 2')
  const fastDeferred = settleFast(fastInStep2, 'r-fast', null)
  assert.equal(mayShow(fastDeferred, 2), false)
  // 2) Once the fast lane settles as `handed`, an unspoken report or fast-lane notice speaks cleanly.
  const withFast = settleFast(fastInStep2, 'r-fast', 'handed')
  assert.equal(mayShow(withFast, 2), true)
  // 3) End-to-end stream gate: async fast claim before Step 1 stream start still shows Step 1's report summary AND Step 2's fastNotice confirmation.
  const committedEvents: Array<{ type: string, seq: number, surfaceOp: string, data: object }> = []
  const sentFrames: Array<Record<string, unknown>> = []
  const session = { id: 's-fast', seq: 0, snapshotEvents: () => committedEvents }
  const agent = { session }
  const ctxBus = Object.assign(new EventEmitter(), { agents: { get: () => agent }, effect() {} })
  const portBus = Object.assign(new EventEmitter(), { connected: true, send: (frame: Record<string, unknown>) => { sentFrames.push(frame); return true } })
  let streamLedger = admitReport(atStep(EMPTY_LEDGER, 1))
  installAssistantStream(ctxBus as unknown as Context, portBus as unknown as NodeJS.Process, (_sid, step) => mayShow(streamLedger, step), () => { streamLedger = settleSpoken(streamLedger) })
  portBus.emit('message', { type: 'assistant_stream_bind', version: 1, operation: 'op-1', sessionId: 's-fast' })
  // Interjection arrives and is claimed by fast lane AFTER Step 1 inputs were read, BEFORE Step 1 stream starts:
  streamLedger = claimFast(streamLedger, 'r-next')!
  const emitStep = (step: number, text: string) => {
    ctxBus.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1, step, attemptId: step } })
    const ev = { type: 'assistant/message', seq: session.seq++, surfaceOp: 'append', data: { turn: 1, step, message: { content: [{ type: 'text', text }] } } }
    committedEvents.push(ev)
    ctxBus.emit('session/event', session, ev)
    ctxBus.emit('agent/assistant-stream', { agent, frame: { type: 'end', turn: 1, step, attemptId: step, outcome: { kind: 'committed', seq: ev.seq, eventType: ev.type } } })
  }
  emitStep(1, '后台任务摘要')
  assert.equal(streamLedger.reportPending, false, 'Step 1 report summary was shown and settled reportPending')
  // Step 2: fast lane settled as handed, DSH commits r-next (`register`) + fastNotice (`admitFastNotice`):
  streamLedger = admitFastNotice(register(atStep(settleFast(streamLedger, 'r-next', 'handed'), 2), 'r-next'))
  emitStep(2, '插话已交给后台')
  portBus.emit('message', { type: 'assistant_stream_flush', version: 1, operation: 'op-1' })
  const flushed = sentFrames.at(-1) as { messages?: Array<{ blocks: Array<{ text: string }> }>, finalReply?: boolean }
  assert.deepEqual(flushed.messages?.map(m => m.blocks.map(b => b.text).join('')), ['后台任务摘要', '插话已交给后台'])
  assert.equal(flushed.finalReply, true)
})
