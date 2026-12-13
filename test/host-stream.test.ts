import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSessionTurnStream, type StreamableEventLike } from '../plugins/host/lib/turn-stream.ts'
import { createDshOperations } from '../src/backend/dsh-operations.ts'
import { decodeUpdate } from '../src/renderer/agent-event-decoder.ts'
import type { ConversationUpdate } from '../src/renderer/conversation-types.ts'
import { initialState, reduce } from '../src/renderer/state.ts'

test('host session recreation cannot reuse the identity of a committed answer after a dsh crash', () => {
  const first = createSessionTurnStream({ sessionId: 'same-session', emit: () => {}, getGate: () => ({ gate: () => true }) })
  const restarted = createSessionTurnStream({ sessionId: 'same-session', emit: () => {}, getGate: () => ({ gate: () => true }) })
  const old = first.beginTurn(0)
  const next = restarted.beginTurn(0)
  assert.notEqual(old.operationKey, next.operationKey)
})

test('first block-end wins per index and late frames from an ended operation cannot reach a reused session', async () => {
  const updates: ConversationUpdate[] = []
  let releasePrompt!: (res: { stopReason: 'end_turn', finalReply: boolean }) => void
  const ops = createDshOperations({
    connection: () => ({
      prompt: () => new Promise(resolve => { releasePrompt = resolve }),
      cancel: async () => {},
    }),
    cancelPermissions: () => {},
    streamUpdate: (_sid, update) => {
      const decoded = decodeUpdate(update)
      if (decoded) updates.push(decoded)
    },
  })

  const stream = createSessionTurnStream({
    sessionId: 's',
    emit: update => ops.forwardStream('s', update),
    getGate: () => ({ gate: () => true }),
  })
  const turn = stream.beginTurn(0)
  const runDone = ops.run({
    sessionId: 's',
    prompt: [{ type: 'text', text: 'question' }],
    onEnd: () => {},
    onError: () => {},
  })
  await new Promise(resolve => setImmediate(resolve))

  turn.onAssistantStream({ type: 'start', attemptId: 'a1', turn: 1, step: 0 })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'text-delta', index: 7, text: 'draft' } })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'block-end', index: 7, block: { type: 'text', text: 'corrected' } } })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'text-delta', index: 7, text: 'ignored' } })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'block-end', index: 7, block: { type: 'text', text: 'ignored too' } } })
  const committed: StreamableEventLike = {
    seq: 1,
    type: 'assistant/message',
    data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'final' }] } },
  }
  turn.onAssistantEvent(committed)
  turn.onAssistantStream({ type: 'end', attemptId: 'a1', turn: 1, step: 0, outcome: { kind: 'committed', seq: 1, eventType: 'assistant/message' } })
  const finalReply = turn.reconcile([committed])
  releasePrompt({ stopReason: 'end_turn', finalReply })
  await runDone

  let state = reduce(initialState, { type: 'user_prompt', text: 'question', at: 0 })
  for (const update of updates) state = reduce(state, { type: 'acp_update', update, at: 1 })
  assert.deepEqual(state.messages.map(m => m.text), ['question', 'final'])

  // Stale delta for an unopened key on a new operation is ignored:
  let releaseNext!: (res: { stopReason: 'end_turn', finalReply: boolean }) => void
  const ops2 = createDshOperations({
    connection: () => ({
      prompt: () => new Promise(resolve => { releaseNext = resolve }),
      cancel: async () => {},
    }),
    cancelPermissions: () => {},
    streamUpdate: (_sid, update) => {
      const decoded = decodeUpdate(update)
      if (decoded) updates.push(decoded)
    },
  })
  const run2 = ops2.run({ sessionId: 's', prompt: [{ type: 'text', text: 'q2' }], onEnd: () => {}, onError: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  const countBefore = updates.length
  ops2.forwardStream('s', { sessionUpdate: 'viva_stream', key: 'stale-key', kind: 'delta', index: 0, blockType: 'text', text: 'stale' })
  assert.equal(updates.length, countBefore)
  releaseNext({ stopReason: 'end_turn', finalReply: false })
  await run2
})

test('interleaved delta-only blocks, failed attempt, retry and partial cancel settle without stale content', () => {
  let state = reduce(initialState, { type: 'user_prompt', text: 'q', at: 0 })
  const update = (key: string, kind: 'delta' | 'settle', values: Record<string, unknown>) => {
    const decoded = decodeUpdate({ sessionUpdate: 'viva_stream', key, kind, ...values })
    assert.ok(decoded)
    state = reduce(state, { type: 'acp_update', at: 1, update: decoded })
  }
  update('failed', 'delta', { index: 0, blockType: 'text', text: 'wrong' })
  update('failed', 'delta', { index: 1, blockType: 'reasoning', text: 'wrong thought' })
  update('failed', 'settle', { blocks: [] })
  assert.equal(state.thoughts.length, 0)
  assert.equal(state.timeline.length, 0)
  update('retry', 'delta', { index: 3, blockType: 'text', text: 'A' })
  update('retry', 'delta', { index: 9, blockType: 'text', text: 'B' })
  update('retry', 'delta', { index: 3, blockType: 'text', text: 'C' })
  assert.equal(state.messages.at(-1)?.text, 'ACB')
  update('retry', 'settle', { blocks: [{ type: 'text', text: 'AC' }] })
  assert.deepEqual(state.messages.map(m => m.text), ['q', 'AC'])
  assert.equal(state.messages.at(-1)?.open, false)
})

test('turn stream projects visible live events, settles from matching session/event, and omits private tool arguments', () => {
  const sent: unknown[] = []
  const stream = createSessionTurnStream({
    sessionId: 's',
    emit: update => sent.push(update),
    getGate: () => ({ gate: () => true }),
  })
  const turn = stream.beginTurn(0)
  turn.onAssistantStream({ type: 'start', attemptId: 'a1', turn: 1, step: 0 })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: 'early' } })
  turn.onAssistantStream({ type: 'chunk', attemptId: 'a1', turn: 1, step: 0, chunk: { type: 'tool-call-delta', index: 1 } })
  const ev: StreamableEventLike = {
    seq: 4,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 0,
      message: {
        content: [
          { type: 'text', text: 'canonical' },
          { type: 'tool-call', text: 'private' },
        ],
      },
    },
  }
  turn.onAssistantEvent(ev)
  turn.onAssistantStream({ type: 'end', attemptId: 'a1', turn: 1, step: 0, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 4 } })
  const delta = sent.find(m => (m as { kind?: string }).kind === 'delta') as { text?: string } | undefined
  assert.equal(delta?.text, 'early')
  assert.deepEqual((sent.at(-1) as { blocks?: unknown }).blocks, [{ type: 'text', text: 'canonical' }])
  assert.doesNotMatch(JSON.stringify(sent), /private/)
})

test('disposing or cancelling an operation with an open attempt rolls back provisional output cleanly', async () => {
  const updates: ConversationUpdate[] = []
  const ops = createDshOperations({
    connection: () => ({
      prompt: () => new Promise(() => {}),
      cancel: async () => {},
    }),
    cancelPermissions: () => {},
    streamUpdate: (_sid, update) => {
      const decoded = decodeUpdate(update)
      if (decoded) updates.push(decoded)
    },
  })
  void ops.run({ sessionId: 's', prompt: [{ type: 'text', text: 'q' }], onEnd: () => {}, onError: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  ops.forwardStream('s', { sessionUpdate: 'viva_stream', key: 'k1', kind: 'start' })
  ops.forwardStream('s', { sessionUpdate: 'viva_stream', key: 'k1', kind: 'delta', index: 0, blockType: 'text', text: 'partial' })
  ops.dispose()

  let state = reduce(initialState, { type: 'user_prompt', text: 'q', at: 0 })
  for (const update of updates) state = reduce(state, { type: 'acp_update', update, at: 1 })
  assert.deepEqual(state.messages.map(m => m.text), ['q'])
})

test('toolContentBlockToWire and projectToolResultContent bound per-block and aggregate tool updates and degrade corrupt attachments', async () => {
  const { projectToolResultContent, toolContentBlockToWire } = await import('../plugins/host/lib/content.ts')
  const head = 'HEAD_MARKER_' + 'a'.repeat(200_000)
  const tail = 'z'.repeat(70_000) + '_TAIL_MARKER'
  const converted = await toolContentBlockToWire({ get: () => undefined } as never, {
    type: 'text',
    text: head + tail,
  })
  assert.equal(converted?.type, 'text')
  assert.ok(converted && converted.type === 'text')
  assert.ok(converted.text.startsWith('HEAD_MARKER_'))
  assert.ok(converted.text.endsWith('_TAIL_MARKER'))
  assert.match(converted.text, /truncated for live wire/)
  assert.ok(converted.text.length < 260_000)

  // Four 3 MiB images + one corrupt attachment stay within aggregate wire budget and never abort completion:
  const threeMiB = new Uint8Array(3 * 1024 * 1024)
  const mockCtx = {
    get: (key: string) => key === 'attachments'
      ? {
          readImage: async (ref: { id: string }) => {
            if (ref.id === 'corrupt') throw new Error('corrupt file')
            return { data: threeMiB, ref: { mediaType: 'image/png' } }
          },
        }
      : undefined,
  } as never
  const blocks = [
    { type: 'image', attachment: { id: 'corrupt' } as never },
    { type: 'image', attachment: { id: 'img1' } as never },
    { type: 'image', attachment: { id: 'img2' } as never },
    { type: 'image', attachment: { id: 'img3' } as never },
    { type: 'image', attachment: { id: 'img4' } as never },
  ]
  const projected = await projectToolResultContent(mockCtx, blocks)
  const serializedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8')
  assert.ok(serializedBytes <= 8 * 1024 * 1024 + 512, `projected bytes ${serializedBytes} must stay within 8 MiB budget`)
  assert.equal(projected[0]?.content.type, 'text')
  assert.match((projected[0]?.content as { text: string }).text, /tool attachment unavailable/)
  assert.match((projected.at(-1)?.content as { text: string }).text, /omitted for live wire budget/)
})

test('viva-host fails closed on main session without routing, maps report I/O errors to failed, preserves outputTail order, and fails oversized settle', async t => {
  const { EventEmitter } = await import('node:events')
  const { Duplex } = await import('node:stream')
  const { Context } = await import('@deepseek-ai/cordis')
  const { apply: applyHost } = await import('../plugins/host/index.ts')
  const { createRpcPeer } = await import('../src/shared/node/dsh-ipc-transport.ts')
  const { createDshBridge } = await import('../src/backend/dsh-bridge.ts')
  const { testRequests } = await import('./fixtures/request-routing.ts')
  const { createFakeHostChild } = await import('./fixtures/in-memory-host-ipc.ts')

  function makeHostContext(options: { maxFrameBytes?: number, failReportOpen?: boolean } = {}) {
    const ctx = new Context()
    const port = new EventEmitter() as unknown as NodeJS.Process
    const agentsMap = new Map<string, any>()

    const a = new Duplex({
      read() {},
      write(chunk, _enc, cb) { b.push(chunk); cb() },
      final(cb) { b.push(null); cb() },
    })
    const b = new Duplex({
      read() {},
      write(chunk, _enc, cb) { a.push(chunk); cb() },
      final(cb) { a.push(null); cb() },
    })
    const backendPeer = createRpcPeer(a, options.maxFrameBytes ? { maxFrameBytes: options.maxFrameBytes } : {})
    const hostPeer = createRpcPeer(b, options.maxFrameBytes ? { maxFrameBytes: options.maxFrameBytes } : {})

    const emitEvent = (name: string, ...args: unknown[]) => {
      ;(ctx as any).emit(name, ...args)
    }

    ctx.provide('llm', {
      resolveCallConfig: async (sel: unknown) => sel,
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    } as never)
    ctx.provide('sessions', {
      get: (id: string) => agentsMap.get(String(id))?.session,
      flush: async () => true,
    } as never)
    ctx.provide('sessionPersistence', {
      stat: async (id: string) => String(id).startsWith('resumable-')
        ? { header: { id: String(id), cwd: '/tmp', origin: 'user' } }
        : undefined,
      open: async () => {
        if (options.failReportOpen) throw new Error('EIO: simulated disk read failure')
        const notFound = new Error('missing')
        notFound.name = 'SessionPersistenceNotFoundError'
        throw notFound
      },
    } as never)
    const buildAgentHandle = (sessionId: string, cwd: string) => {
      const events: any[] = []
      const idleResolvers: Array<() => void> = []
      const registeredTools = new Map<string, any>()
      const mutedSections = new Set<string>()
      let restrictedAllow: string[] | null = null
      let restrictedDeny: string[] | null = null
      const session = {
        id: sessionId,
        header: { id: sessionId, cwd },
        get seq() { return events.length },
        snapshotEvents: () => [...events],
        ownEvents: () => [...events],
        requestContext: () => undefined,
      }
      const agent: any = {
        id: sessionId,
        session,
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }) },
        get restrictedAllow() { return restrictedAllow },
        get restrictedDeny() { return restrictedDeny },
        get registeredTools() { return registeredTools },
        get mutedSections() { return mutedSections },
        ctx: {
          tools: {
            restrict: ({ allow, deny }: { allow?: string[], deny?: string[] }) => {
              if (agent.failNextRestrict) {
                agent.failNextRestrict = false
                throw new Error('transient restrict failure')
              }
              if (allow !== undefined) restrictedAllow = allow
              if (deny !== undefined) restrictedDeny = deny
              return () => {
                if (allow !== undefined) restrictedAllow = null
                if (deny !== undefined) restrictedDeny = null
              }
            },
            get: (name: string) => registeredTools.get(name),
            register: (tool: any) => {
              registeredTools.set(tool.name, tool)
              return () => { registeredTools.delete(tool.name) }
            },
          },
          systemPrompt: {
            section: ({ name }: { name: string }) => {
              if (agent.failNextSection) {
                agent.failNextSection = false
                throw new Error('transient section failure')
              }
              if (mutedSections.has(name)) throw new Error(`prompt section "${name}" is already registered in this scope`)
              mutedSections.add(name)
              return () => { mutedSections.delete(name) }
            },
            getSectionOrder: () => 0,
          },
          plugin: () => ({ dispose: () => {} }),
        },
        whenIdle: () => agent.status === 'idle' ? Promise.resolve() : new Promise<void>(r => idleResolvers.push(r)),
        cancel: () => {
          agent.status = 'idle'
          for (const r of idleResolvers.splice(0)) r()
        },
        followup: (msg: any) => {
          agent.status = 'running'
          emitEvent('agent/status', { agent, status: 'running' })
          emitEvent('agent/inbox/claimed', { agent, message: msg, turn: 1 })
          queueMicrotask(() => {
            if (agent.onRunTurn) {
              agent.onRunTurn({ events, session, emitEvent, finishIdle: () => {
                agent.status = 'idle'
                emitEvent('agent/status', { agent, status: 'idle' })
                for (const r of idleResolvers.splice(0)) r()
              } })
            }
          })
        },
      }
      agentsMap.set(String(sessionId), agent)
      emitEvent('agent/created', { agent })
      return { agent, dispose: async () => { agentsMap.delete(String(sessionId)) } }
    }
    let onInsideResume: (() => void) | undefined
    ctx.provide('agents', {
      get: (id: string) => agentsMap.get(String(id)),
      create: async ({ sessionId, meta }: { sessionId: string, meta: { cwd: string } }) => buildAgentHandle(String(sessionId), meta.cwd),
      resume: async ({ resumeSessionId }: { resumeSessionId: string }) => {
        const handle = buildAgentHandle(String(resumeSessionId), '/tmp')
        onInsideResume?.()
        return handle
      },
    } as never)
    ctx.provide('tools', {
      get: (toolName: string) => toolName === 'schedule_create' || toolName === 'cleanup_worktrees' ? { name: toolName } : undefined,
      register: () => {},
    } as never)

    applyHost(ctx, {}, { port, peer: hostPeer })
    const closeAll = async () => {
      backendPeer.close()
      hostPeer.close()
    }
    return {
      ctx,
      backendPeer,
      hostPeer,
      agentsMap,
      emitEvent,
      closeAll,
      setOnInsideResume: (fn?: () => void) => { onInsideResume = fn },
    }
  }

  // 1. P1-1: Without viva-routing registered, main-session creation / routing.bind / main prompt all fail closed,
  //    and unloading viva-routing after binding also fails closed:
  {
    const h = makeHostContext()
    await assert.rejects(
      () => h.backendPeer.request('session.create', { cwd: '/tmp', role: 'main' }),
      /viva-routing is not ready/,
    )
    const created = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    await assert.rejects(
      () => h.backendPeer.request('routing.bind', { sessionId: created.sessionId }),
      /viva-routing is not ready/,
    )
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', {
        sessionId: created.sessionId,
        role: 'main',
        blocks: [{ type: 'text', text: 'unrouted prompt' }],
      }),
      /viva-routing is not ready/,
    )

    // Register routing handlers + gate -> routing.bind succeeds; then unload -> main prompt fails closed!
    const boundIds = new Set<string>()
    const offHandlers = h.ctx.vivaHost.registerRoutingHandlers({
      onBind: sid => { boundIds.add(sid); return true },
      isBound: agent => boundIds.has(String(agent.session.id)),
      onForeground: () => {},
      onRouteTask: async () => ({ ok: false }),
    })
    const offGate = h.ctx.vivaHost.setStreamGate(() => true)
    await h.backendPeer.request('routing.bind', { sessionId: created.sessionId })
    offHandlers()
    offGate()
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', {
        sessionId: created.sessionId,
        role: 'main',
        blocks: [{ type: 'text', text: 'after routing unloaded' }],
      }),
      /viva-routing is not ready/,
    )
    await h.closeAll()
  }

  // 2. P1-2: Storage I/O failure during report.status returns 'failed' (so task-reports retries), while disconnect returns 'unavailable':
  {
    const h = makeHostContext({ failReportOpen: true })
    const child = createFakeHostChild()
    const bridge = createDshBridge({
      dshBin: '/fake/dsh',
      profile: 'viva',
      cwd: '/tmp',
      routing: testRequests(),
      emit: () => {},
      spawnFn: (() => child) as never,
      ipcFactory: async () => ({
        endpoint: '/in-memory/report.sock',
        token: '0'.repeat(64),
        waitForPeer: async () => h.backendPeer,
        close: async () => { await h.closeAll() },
      }),
    })
    await bridge.start()
    const status = await bridge.reportStatus('old-session', 'rep-1', 'a'.repeat(64))
    assert.equal(status, 'failed', 'I/O failure maps to retryable failed, not unavailable')
    child.exit(0)
    await bridge.dispose()
    const disconnectedStatus = await bridge.reportStatus('old-session', 'rep-1', 'a'.repeat(64))
    assert.equal(disconnectedStatus, 'unavailable')
  }

  // 3. P2-1: Async tool/result followed by two synchronous tool/call notifications preserves strict [result, call-1, call-2] order:
  {
    const h = makeHostContext()
    const order: string[] = []
    h.backendPeer.onNotification('session.update', raw => {
      const { update } = raw as { update: { sessionUpdate: string, toolCallId?: string } }
      order.push(`${update.sessionUpdate}:${update.toolCallId ?? ''}`)
    })
    const { sessionId } = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    const agent = h.agentsMap.get(sessionId)!

    h.emitEvent('session/event', agent.session, {
      seq: 1,
      type: 'tool/result',
      data: { message: { toolCallId: 'r0', isError: false, content: [{ type: 'text', text: 'done' }] } },
    })
    h.emitEvent('session/event', agent.session, {
      seq: 2,
      type: 'tool/call',
      data: { callId: 'c1', name: 'read_file', arguments: '{}' },
    })
    await Promise.resolve()
    h.emitEvent('session/event', agent.session, {
      seq: 3,
      type: 'tool/call',
      data: { callId: 'c2', name: 'edit_file', arguments: '{}' },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(order, ['tool_call_update:r0', 'tool_call:c1', 'tool_call:c2'])
    await h.closeAll()
  }

  // 4. P2-3: Oversized settle frame fails session.prompt explicitly instead of silently returning finalReply: true:
  {
    const h = makeHostContext({ maxFrameBytes: 400 })
    const workerBound = new Set<string>()
    h.ctx.vivaHost.registerRoutingHandlers({
      onBind: () => true,
      isBound: () => true,
      onBindWorker: sid => { workerBound.add(sid); return true },
      isWorkerBound: agent => workerBound.has(String(agent.session.id)),
      onForeground: () => {},
      onRouteTask: async () => ({ ok: false }),
    })
    h.ctx.vivaHost.setStreamGate(() => true)
    const receivedKinds: string[] = []
    h.backendPeer.onNotification('session.update', raw => {
      const { update } = raw as { update: { kind?: string } }
      if (update.kind) receivedKinds.push(update.kind)
    })
    const { sessionId } = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    const agent = h.agentsMap.get(sessionId)!
    agent.onRunTurn = ({ events, session, emitEvent, finishIdle }: any) => {
      const bigReply = 'R'.repeat(600)
      emitEvent('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a1', turn: 1, step: 0 } })
      const msgEvent = {
        seq: 1,
        type: 'assistant/message',
        data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: bigReply }] } },
      }
      events.push(msgEvent)
      emitEvent('session/event', session, msgEvent)
      emitEvent('agent/assistant-stream', {
        agent,
        frame: { type: 'end', attemptId: 'a1', turn: 1, step: 0, outcome: { kind: 'committed', seq: 1, eventType: 'assistant/message' } },
      })
      emitEvent('session/event', session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      finishIdle()
    }

    await assert.rejects(
      () => h.backendPeer.request('session.prompt', {
        sessionId,
        role: 'task',
        blocks: [{ type: 'text', text: 'hi' }],
      }),
      /turn output delivery failed/,
    )
    assert.deepEqual(receivedKinds, ['start'])
    await h.closeAll()
  }

  // 5. Round 2 P1: Real viva-routing narrow() does not mark narrowed on transient failure (retry re-runs narrow),
  //    and mid-resume routing unload disposes the AgentHandle so retry succeeds cleanly:
  {
    const { apply: applyRouting } = await import('../plugins/routing/index.ts')
    const h = makeHostContext()
    applyRouting(h.ctx, { prefix: 'router', suffix: '' })

    const { sessionId } = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    const agent = h.agentsMap.get(sessionId)!
    agent.failNextRestrict = true
    await assert.rejects(
      () => h.backendPeer.request('routing.bind', { sessionId }),
      /transient restrict failure/,
    )
    assert.equal(agent.restrictedAllow, null)
    // Second bind retries narrow() cleanly instead of falsely treating the failed first attempt as bound:
    await h.backendPeer.request('routing.bind', { sessionId })
    assert.ok(Array.isArray(agent.restrictedAllow))
    assert.equal(agent.registeredTools.has('commit_route'), true)

    // Worker mid-install failure rolls back partial restrict() and refuses to queue prompt; retry binds cleanly:
    const { sessionId: workerSid } = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    const worker = h.agentsMap.get(workerSid)!
    let workerQueued = false
    worker.onRunTurn = ({ session, emitEvent, finishIdle }: any) => {
      workerQueued = true
      emitEvent('session/event', session, { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      finishIdle()
    }
    worker.failNextSection = true
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', {
        sessionId: workerSid,
        role: 'task',
        blocks: [{ type: 'text', text: 'run task' }],
      }),
      /transient section failure/,
    )
    assert.equal(workerQueued, false, 'prompt must not queue when worker binding fails')
    assert.equal(worker.restrictedDeny, null, 'partial tools.restrict rolled back on failure')
    assert.equal(worker.mutedSections.size, 0, 'no dangling section registration after rollback')
    // Retry succeeds cleanly and stays idempotent on a second turn:
    await h.backendPeer.request('session.prompt', {
      sessionId: workerSid,
      role: 'task',
      blocks: [{ type: 'text', text: 'run task retry' }],
    })
    assert.equal(workerQueued, true)
    assert.deepEqual(worker.restrictedDeny, ['schedule_create', 'cleanup_worktrees'])
    assert.ok(worker.mutedSections.has('harness:identity'))
    await h.backendPeer.request('session.prompt', {
      sessionId: workerSid,
      role: 'task',
      blocks: [{ type: 'text', text: 'run task turn 2' }],
    })
    await h.closeAll()
  }

  // 5b. Codex P1-1 + P1-2: Explicit worker role fails closed when viva-routing is missing or unloaded (0 followup calls),
  //     and real Cordis/SystemPrompt suffix conflict rolls back prefix + restrict synchronously so retry renders new persona:
  {
    // Part A: worker prompt fails closed when routing handlers are missing or unloaded before queue.
    const h = makeHostContext()
    const { sessionId: prewarmedSid } = await h.backendPeer.request<{ sessionId: string }>('session.create', { cwd: '/tmp' })
    const prewarmedAgent = h.agentsMap.get(prewarmedSid)!
    let followupCalls = 0
    const origFollowup = prewarmedAgent.followup
    prewarmedAgent.followup = (msg: any) => { followupCalls += 1; return origFollowup(msg) }
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', { sessionId: prewarmedSid, role: 'task', blocks: [{ type: 'text', text: 'blocked' }] }),
      /viva-routing is not ready/,
    )
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', { sessionId: prewarmedSid, role: 'unattended', blocks: [{ type: 'text', text: 'blocked' }] }),
      /viva-routing is not ready/,
    )
    assert.equal(followupCalls, 0, 'worker prompt never enters followup when routing is absent')

    const offH = h.ctx.vivaHost.registerRoutingHandlers({
      onBind: () => true,
      isBound: () => true,
      onBindWorker: () => true,
      isWorkerBound: () => true,
      onForeground: () => {},
      onRouteTask: async () => ({ ok: false }),
    })
    const offG = h.ctx.vivaHost.setStreamGate(() => true)
    offH()
    offG()
    await assert.rejects(
      () => h.backendPeer.request('session.prompt', { sessionId: prewarmedSid, role: 'task', blocks: [{ type: 'text', text: 'blocked after unload' }] }),
      /viva-routing is not ready/,
    )
    assert.equal(followupCalls, 0, 'worker prompt never enters followup after routing unload')
    await h.closeAll()

    // Part B: real Cordis + real SystemPrompt suffix collision rolls back prefix + tools.restrict synchronously.
    const { SystemPrompt, PERSONA_SUFFIX_SECTION } = await import('@deepseek-ai/dsh-system-prompt')
    const { createScope } = await import('@deepseek-ai/dsh-scope')
    const { apply: applyRouting } = await import('../plugins/routing/index.ts')
    const { VivaHostService } = await import('../plugins/host/lib/service.ts')

    const rCtx = new Context()
    const sp = new SystemPrompt(rCtx, SystemPrompt.Config({ personaPrefix: 'DEFAULT_WORKER_PREFIX', personaSuffix: '' }))
    let registeredHandlers: any = null
    new VivaHostService(rCtx, {
      setStreamGate: () => () => {},
      announce: () => false,
      decideRoute: async () => ({ accepted: false, reason: 'unused' }),
      readWorkList: async () => ({ now: 0, items: [] }),
      getWorktreeAdoptionGrant: () => null,
      notifyBudget: () => {},
      registerRoutingHandlers: handlers => { registeredHandlers = handlers; return () => { registeredHandlers = null } },
      executeBrowser: async () => '',
      createPluginPort: () => null,
    })
    const realAgents = new Map<string, any>()
    let activeDeny: string[] | null = null
    rCtx.provide('agents', { get: (id: string) => realAgents.get(String(id)) } as never)
    rCtx.provide('tools', {
      get: (name: string) => name === 'schedule_create' ? { name } : undefined,
      restrict: ({ deny }: { deny?: string[] }) => {
        activeDeny = deny ?? null
        return () => { activeDeny = null }
      },
      register: () => () => {},
    } as never)
    rCtx.provide('llm', { resolveCallConfig: async (s: unknown) => s } as never)
    applyRouting(rCtx, { prefix: 'MAIN_PREFIX', suffix: '', unattendedPrefix: 'UNATTENDED_CLEAN_PREFIX' })

    const fakeAgent: any = {
      id: 'w-real-sp',
      session: { id: 'w-real-sp', header: { id: 'w-real-sp', cwd: '/tmp', origin: 'user' } },
      inbox: { nextStep: [] },
      status: 'idle',
      model: { current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }) },
    }
    const scope = createScope(rCtx, fakeAgent)
    fakeAgent.ctx = scope.ctx
    realAgents.set('w-real-sp', fakeAgent)

    // Fail the second registration after the prefix and tool restriction have been installed.
    const registerSection = SystemPrompt.prototype.section
    const registration = t.mock.method(SystemPrompt.prototype, 'section', function (this: InstanceType<typeof SystemPrompt>, section: Parameters<typeof registerSection>[0]) {
      if (section.name === PERSONA_SUFFIX_SECTION) throw new Error('suffix registration failed')
      return registerSection.call(this, section)
    })
    assert.throws(() => registeredHandlers.onBindWorker('w-real-sp', 'unattended'), /suffix registration failed/)
    assert.equal(registeredHandlers.isWorkerBound(fakeAgent, 'unattended'), false, 'failed bind must not mark boundRole')
    assert.equal(activeDeny, null, 'tools.restrict rolled back after persona suffix collision')
    const afterRollback = await sp.assemble({ scope: fakeAgent })
    assert.match(afterRollback.sections.map(s => s.text).join('\n'), /DEFAULT_WORKER_PREFIX/, 'prefix rolled back to default')
    assert.doesNotMatch(afterRollback.sections.map(s => s.text).join('\n'), /UNATTENDED_CLEAN_PREFIX/)

    // Remove the conflict and retry: binding now succeeds and assembles the unattended persona cleanly.
    registration.mock.restore()
    assert.equal(registeredHandlers.onBindWorker('w-real-sp', 'unattended'), true)
    assert.equal(registeredHandlers.isWorkerBound(fakeAgent, 'unattended'), true)
    assert.deepEqual(activeDeny, ['schedule_create'])
    const afterRetry = await sp.assemble({ scope: fakeAgent })
    assert.match(afterRetry.sections.map(s => s.text).join('\n'), /UNATTENDED_CLEAN_PREFIX/)
    assert.doesNotMatch(afterRetry.sections.map(s => s.text).join('\n'), /DEFAULT_WORKER_PREFIX/)
    await scope.dispose()
  }

  // 6. Round 2 P1 + P2: Mid-resume routing unload releases AgentHandle so retry resumes cleanly,
  //    and mid-attempt gate unload suppresses remaining deltas and settles empty rollback:
  {
    const h = makeHostContext()
    const boundIds = new Set<string>()
    let offHandlers = h.ctx.vivaHost.registerRoutingHandlers({
      onBind: sid => { boundIds.add(sid); return true },
      isBound: agent => boundIds.has(String(agent.session.id)),
      onUnbind: sid => { boundIds.delete(sid) },
      onForeground: () => {},
      onRouteTask: async () => ({ ok: false }),
    })
    let offGate = h.ctx.vivaHost.setStreamGate(() => true)

    // Unload routing right inside ctx.agents.resume (after handle created, before onCreated check):
    h.setOnInsideResume(() => {
      offHandlers()
      offGate()
    })
    await assert.rejects(
      () => h.backendPeer.request('session.resume', { sessionId: 'resumable-1', cwd: '/tmp', role: 'main' }),
      /viva-routing is not ready/,
    )
    assert.equal(h.agentsMap.has('resumable-1'), false, 'failed resume must dispose AgentHandle')

    // Re-mount routing -> retry resume now succeeds instead of failing with "session is already active":
    h.setOnInsideResume(undefined)
    offHandlers = h.ctx.vivaHost.registerRoutingHandlers({
      onBind: sid => { boundIds.add(sid); return true },
      isBound: agent => boundIds.has(String(agent.session.id)),
      onUnbind: sid => { boundIds.delete(sid) },
      onForeground: () => {},
      onRouteTask: async () => ({ ok: false }),
    })
    offGate = h.ctx.vivaHost.setStreamGate(() => true)
    await h.backendPeer.request('session.resume', { sessionId: 'resumable-1', cwd: '/tmp', role: 'main' })

    // Now start a visible stream on main session, then unload gate mid-attempt -> remaining chunks suppressed and settle rolls back:
    const streamUpdates: Array<{ kind: string, text?: string, blocks?: unknown[] }> = []
    h.backendPeer.onNotification('session.update', raw => {
      const { update } = raw as { update: { sessionUpdate: string, kind: string, text?: string, blocks?: unknown[] } }
      if (update.sessionUpdate === 'viva_stream') {
        streamUpdates.push({ kind: update.kind, ...(update.text ? { text: update.text } : {}), ...(update.blocks ? { blocks: update.blocks } : {}) })
      }
    })
    const resumedAgent = h.agentsMap.get('resumable-1')!
    resumedAgent.onRunTurn = ({ events, session, emitEvent, finishIdle }: any) => {
      emitEvent('agent/assistant-stream', { agent: resumedAgent, frame: { type: 'start', attemptId: 'a-rev', turn: 1, step: 0 } })
      emitEvent('agent/assistant-stream', {
        agent: resumedAgent,
        frame: { type: 'chunk', attemptId: 'a-rev', turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: 'before-unload' } },
      })
      // Unload gate mid-attempt!
      offGate()
      emitEvent('agent/assistant-stream', {
        agent: resumedAgent,
        frame: { type: 'chunk', attemptId: 'a-rev', turn: 1, step: 0, chunk: { type: 'text-delta', index: 0, text: 'after-unload-must-drop' } },
      })
      const msgEvent = {
        seq: 1,
        type: 'assistant/message',
        data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'secret unrouted text' }] } },
      }
      events.push(msgEvent)
      emitEvent('session/event', session, msgEvent)
      emitEvent('agent/assistant-stream', {
        agent: resumedAgent,
        frame: { type: 'end', attemptId: 'a-rev', turn: 1, step: 0, outcome: { kind: 'committed', seq: 1, eventType: 'assistant/message' } },
      })
      emitEvent('session/event', session, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      finishIdle()
    }

    const res = await h.backendPeer.request<{ stopReason: string, finalReply: boolean }>('session.prompt', {
      sessionId: 'resumable-1',
      role: 'main',
      blocks: [{ type: 'text', text: 'hello' }],
    })
    assert.equal(res.finalReply, false)
    assert.equal(streamUpdates.some(u => u.text === 'after-unload-must-drop'), false, 'post-unload delta must be suppressed')
    assert.deepEqual(streamUpdates.at(-1), { kind: 'settle', blocks: [] }, 'unloaded gate settles empty rollback')
    await h.closeAll()
  }
})
