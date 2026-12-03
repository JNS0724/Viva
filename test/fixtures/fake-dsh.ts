/**
 * Test double for `dsh --profile <name>`: speaks Viva's single-channel `dsh-host-protocol` over the authenticated
 * `node:net` IPC socket (`connectLocalIpcClient`) and plays deterministic scripts, so integration tests and Playwright
 * desktop smoke exercise the exact production `createDshBridge` code path without live LLM calls.
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  HOST_RPC_INVALID_PARAMS,
  HostRpcError,
  type BackendToHostRequests,
  type HostConfigOption,
  type HostPermissionOption,
  type HostSessionUpdate,
  type HostToBackendRequests,
} from '../../src/shared/dsh-host-protocol.ts'
import { awaitHostBootstrap } from '../../src/shared/node/dsh-host-bootstrap.ts'
import { connectLocalIpcClient, type RpcPeer } from '../../src/shared/node/dsh-ipc-transport.ts'
import { withoutHeaders } from '../../src/shared/request-routing/header.ts'
import type { HostRelayPort } from '../../plugins/memory/lib/host-relay.ts'
import { startFakeMemoryOwner } from './fake-memory-owner.ts'

const STEP_MS = Number(process.env.FAKE_DSH_DELAY_MS ?? 450)
const ROUTE_DELAY_MS = Number(process.env.FAKE_DSH_ROUTE_DELAY_MS ?? 0)
const PIECE_CHARS = 3
const PIECE_RATIO = 1 / 12
const LONG_TASK = /长任务/
const MARKDOWN_DEMO = /格式演示/

export const MARKDOWN_ANSWER = [
  '## 本周进展',
  '',
  '对账系统重构**按计划推进**，*接口联调*还差一步，~~周三上线~~改为周五。详见 [需求文档](https://example.com/spec) 和 `recon_service`。',
  '',
  '- [x] 完成数据迁移',
  '- [ ] 补齐回归测试',
  '  1. 结算口径',
  '  2. 退款链路',
  '',
  '| 模块 | 负责人 | 进度 |',
  '|:--|:--|--:|',
  '| 结算 | 张三 | 80% |',
  '| 退款 | 李四 | 45% |',
  '',
  '```python',
  'def settle(day):',
  '    return [t for t in trades(day) if t.ok]',
  '```',
  '',
  '> 风险：测试环境下周二维护。',
  '',
  '---',
  '',
  '这些不该生效：<script>window.hacked = true</script> [点我](javascript:window.hacked=true) ![远程图](https://example.com/x.png)',
].join('\n')

const LONG_STEPS = 16
const LONG_STEP_RATIO = 1 / 3
const LONG_PIECE_CHARS = 12
const LONG_PIECE_RATIO = 1 / 20
const SESSION_PREFIX = 'fake-session-'
const MODELS = [
  { value: '["fake","fake-flash"]', name: 'Fake Flash' },
  { value: '["fake","fake-pro"]', name: 'Fake Pro' },
]
const EFFORTS = ['off', 'low', 'high', 'max']
const PERMISSION_OPTIONS: readonly HostPermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
]

const cancelled = new Error('cancelled')

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(cancelled)
    const abort = () => { clearTimeout(timer); reject(cancelled) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

const pieces = (text: string, size: number) => {
  const chars = [...text]
  return Array.from({ length: Math.ceil(chars.length / size) }, (_, i) => chars.slice(i * size, (i + 1) * size).join(''))
}

type FakeSession = {
  cwd: string
  model: string
  effort: string
  turn: AbortController | null
}

function configOptions({ model, effort }: Pick<FakeSession, 'model' | 'effort'>): HostConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [{ group: 'fake', name: 'Fake', options: MODELS }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: EFFORTS.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })),
    },
  ]
}

function longAnswer() {
  const days = Array.from(
    { length: LONG_STEPS },
    (_, i) => `${String(i + 1).padStart(2, '0')}. 第 ${i + 1} 份笔记：记录了当天的进展、遇到的阻塞和第二天的计划，其中有两条待办还没有关闭，需要在周会上确认负责人和截止时间。`,
  )
  return [
    `长任务演示完成：一共读取了 ${LONG_STEPS} 份笔记。下面是逐份摘要，内容足够长，用来检查长回复时的滚动行为。`,
    '',
    ...days,
    '',
    '总结：大部分阻塞集中在接口联调和测试环境，建议下周优先处理；其余待办可以按原计划推进。',
  ].join('\n')
}

async function runFakeHost() {
  const bootstrap = await awaitHostBootstrap(process)
  if (!bootstrap) {
    process.exit(0)
  }
  process.channel?.unref?.()

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    process.exit(0)
  }

  const pluginListeners = new Set<(raw: unknown) => void>()
  const peer: RpcPeer = await connectLocalIpcClient({
    endpoint: bootstrap.endpoint,
    token: bootstrap.token,
    peerOptions: { onClose: shutdown },
    onPeer: attached => {
      attached.onNotification('plugin.message', raw => {
        for (const listener of [...pluginListeners]) listener(raw)
      })
    },
  })
  process.on('disconnect', shutdown)

  const pluginPort: HostRelayPort = {
    get connected() {
      return peer.isConnected()
    },
    send(message: object, callback?: (error: Error | null) => void) {
      return peer.notify('plugin.message', message, callback ? err => callback(err ?? null) : undefined)
    },
    on(event: string, listener: (...args: any[]) => void) {
      if (event === 'message') pluginListeners.add(listener as (raw: unknown) => void)
      return pluginPort as NodeJS.Process
    },
    off(event: string, listener: (...args: any[]) => void) {
      if (event === 'message') pluginListeners.delete(listener as (raw: unknown) => void)
      return pluginPort as NodeJS.Process
    },
  }
  const memoryOwnerPromise = startFakeMemoryOwner(pluginPort)
  pluginPort.on('message', raw => {
    if (!raw || typeof raw !== 'object') return
    const message = raw as Record<string, unknown>
    if (message.type !== 'plugins_call' || typeof message.id !== 'string') return
    if (message.op === 'list') {
      peer.notify('plugin.message', { type: 'plugins_result', id: message.id, ok: true, value: { bundles: [], plugins: [] } })
    } else {
      peer.notify('plugin.message', { type: 'plugins_result', id: message.id, ok: false, problem: `unsupported in fake-dsh: ${String(message.op)}` })
    }
  })

  const sessions = new Map<string, FakeSession>()
  let opSeq = 0

  const openSession = (sessionId: string, cwd: string) => {
    const session: FakeSession = { cwd, model: MODELS[0]!.value, effort: 'high', turn: null }
    sessions.set(sessionId, session)
    return session
  }

  const sessionOrThrow = (sessionId: string): FakeSession => {
    const session = sessions.get(sessionId)
    if (!session) throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown session: ${sessionId}`)
    return session
  }

  function turnTools(sessionId: string, operationId: string, signal: AbortSignal) {
    let attemptCount = 0
    let finalReply = false
    const send = (update: HostSessionUpdate) => peer.notify('session.update', { sessionId, update })
    const step = async (update: HostSessionUpdate, ratio = 1) => {
      await sleep(STEP_MS * ratio, signal)
      if (update.sessionUpdate === 'tool_call') finalReply = false
      send(update)
    }
    const stream = async (blockType: 'text' | 'reasoning', text: string, size = PIECE_CHARS, ratio = PIECE_RATIO) => {
      await sleep(STEP_MS, signal)
      const key = `${operationId}:${++attemptCount}`
      send({ sessionUpdate: 'viva_stream', key, kind: 'start' })
      let settled = false
      try {
        for (const piece of pieces(text, size)) {
          if (signal.aborted) throw cancelled
          send({ sessionUpdate: 'viva_stream', key, kind: 'delta', index: 0, blockType, text: piece })
          await sleep(STEP_MS * ratio, signal)
        }
        send({ sessionUpdate: 'viva_stream', key, kind: 'settle', blocks: [{ type: blockType, text }] })
        settled = true
        finalReply = blockType === 'text' && Boolean(text.trim())
      } finally {
        if (!settled) send({ sessionUpdate: 'viva_stream', key, kind: 'settle', blocks: [] })
      }
    }
    const tool = (
      toolCallId: string,
      title: string,
      kind: string,
      extra: { status?: 'pending' | 'in_progress' | 'completed' | 'failed', rawInput?: unknown, locations?: ReadonlyArray<{ path: string }> } = {},
    ): HostSessionUpdate => ({
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind,
      status: extra.status ?? 'in_progress',
      ...(extra.rawInput !== undefined ? { rawInput: extra.rawInput } : {}),
      ...(extra.locations !== undefined ? { locations: extra.locations } : {}),
    })
    const status = (toolCallId: string, value: 'completed' | 'failed'): HostSessionUpdate => ({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: value,
    })
    return { step, stream, tool, status, isFinalReply: () => finalReply }
  }

  async function defaultScript(sessionId: string, operationId: string, session: FakeSession, text: string, signal: AbortSignal): Promise<boolean> {
    const tools = turnTools(sessionId, operationId, signal)
    const id = (name: string) => `${name}-${randomUUID()}`
    const [read, fetch, write] = [id('read'), id('fetch'), id('edit')]
    const model = MODELS.find(m => m.value === session.model)!.name
    await tools.stream('reasoning', '先确认你要的结果，再看看工作区里有什么可以用的材料。')
    await tools.step(tools.tool(read, '读取工作区文件列表', 'read', { locations: [{ path: session.cwd }] }))
    await tools.step(tools.status(read, 'completed'))
    await tools.step(tools.tool(fetch, '查找相关资料', 'fetch', { rawInput: { url: `https://example.com/search?q=${encodeURIComponent(text.slice(0, 40))}` } }))
    await tools.step(tools.status(fetch, 'completed'))
    await tools.stream('text', `收到：「${text}」。这是测试用的假 dsh 的固定回复（模型 ${model}，推理强度 ${session.effort}）。思考和工具调用会出现在右侧「过程」里。`)
    const summary = path.join(session.cwd, 'summary.md')
    await tools.step(tools.tool(write, 'write', 'other', { status: 'pending', rawInput: { path: summary, content: '# 摘要' }, locations: [{ path: summary }] }))
    const decision = await peer.request<HostToBackendRequests['permission.request']['result']>(
      'permission.request',
      {
        sessionId,
        toolCall: { toolCallId: write },
        options: PERMISSION_OPTIONS,
      },
      { signal },
    ).catch(err => {
      if (signal.aborted) throw cancelled
      throw err
    })
    if (signal.aborted) throw cancelled
    const allowed = decision.outcome.outcome === 'selected' && decision.outcome.optionId === 'allow-once'
    await tools.step(tools.status(write, allowed ? 'completed' : 'failed'))
    await tools.stream('text', allowed ? '已写入 summary.md（假 dsh，没有真正写入磁盘）。' : '好的，没有写入。')
    return tools.isFinalReply()
  }

  async function longScript(sessionId: string, operationId: string, session: FakeSession, signal: AbortSignal): Promise<boolean> {
    const tools = turnTools(sessionId, operationId, signal)
    await tools.stream('reasoning', '这是一个长任务：逐份读取笔记，最后汇总。')
    for (let day = 1; day <= LONG_STEPS; day += 1) {
      const name = `day-${String(day).padStart(2, '0')}.md`
      const toolId = `read-${day}-${randomUUID()}`
      await tools.step(tools.tool(toolId, `读取 notes/${name}`, 'read', { locations: [{ path: path.join(session.cwd, 'notes', name) }] }), LONG_STEP_RATIO)
      await tools.step(tools.status(toolId, 'completed'), LONG_STEP_RATIO)
    }
    await tools.stream('text', longAnswer(), LONG_PIECE_CHARS, LONG_PIECE_RATIO)
    return tools.isFinalReply()
  }

  peer.onRequest('host.initialize', async () => {
    await memoryOwnerPromise
    return {
      imagePromptEnabled: true,
      canResume: true,
    }
  })

  peer.onRequest('session.create', async raw => {
    const params = raw as BackendToHostRequests['session.create']['params']
    const sessionId = `${SESSION_PREFIX}${randomUUID()}`
    return { sessionId, configOptions: configOptions(openSession(sessionId, params.cwd)) }
  })

  peer.onRequest('session.resume', async raw => {
    const params = raw as BackendToHostRequests['session.resume']['params']
    if (!params.sessionId.startsWith(SESSION_PREFIX)) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `session is not resumable: ${params.sessionId}`)
    }
    const existing = sessions.get(params.sessionId)
    const session = existing ?? openSession(params.sessionId, params.cwd)
    sessions.set(params.sessionId, session)
    return { configOptions: configOptions(session) }
  })

  peer.onRequest('session.close', async raw => {
    const params = raw as BackendToHostRequests['session.close']['params']
    const session = sessions.get(params.sessionId)
    session?.turn?.abort()
    sessions.delete(params.sessionId)
    return {}
  })

  peer.onRequest('session.setConfig', async raw => {
    const params = raw as BackendToHostRequests['session.setConfig']['params']
    const session = sessionOrThrow(params.sessionId)
    const field = params.configId === 'model' ? 'model' : params.configId === 'reasoning_effort' ? 'effort' : null
    if (!field) throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown session config option: ${params.configId}`)
    const allowed = params.configId === 'model' ? MODELS.map(m => m.value) : EFFORTS
    if (typeof params.value !== 'string' || !allowed.includes(params.value)) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `unknown ${params.configId} option: ${String(params.value)}`)
    }
    session[field] = params.value
    return { configOptions: configOptions(session) }
  })

  peer.onRequest('session.prompt', async raw => {
    const params = raw as BackendToHostRequests['session.prompt']['params']
    const session = sessionOrThrow(params.sessionId)
    const controller = new AbortController()
    session.turn = controller
    const operationId = `fake-op-${++opSeq}`
    const memoryOwner = await memoryOwnerPromise
    const wireText = params.blocks.map(block => block.type === 'text' ? block.text : '').join('\n')
    const intake = wireText ? await memoryOwner?.receive(params.sessionId, wireText).catch(() => undefined) : undefined
    const text = withoutHeaders(wireText)
    let completed = false
    const images = params.blocks.filter(
      (block): block is Extract<typeof params.blocks[number], { type: 'image' }> =>
        block.type === 'image' && Boolean((block.path || block.data) && block.mimeType),
    )
    try {
      peer.notify('session.running', { sessionId: params.sessionId })
      let finalReply = false
      if (images.length) {
        const tools = turnTools(params.sessionId, operationId, controller.signal)
        await tools.stream('text', `看到了 ${images.length} 张图片（${images.map(i => i.mimeType).join('、')}）`, PIECE_CHARS, PIECE_RATIO)
        finalReply = tools.isFinalReply()
      } else if (LONG_TASK.test(text)) {
        finalReply = await longScript(params.sessionId, operationId, session, controller.signal)
      } else if (MARKDOWN_DEMO.test(text)) {
        const tools = turnTools(params.sessionId, operationId, controller.signal)
        await tools.stream('text', MARKDOWN_ANSWER, LONG_PIECE_CHARS, LONG_PIECE_RATIO)
        finalReply = tools.isFinalReply()
      } else {
        finalReply = await defaultScript(params.sessionId, operationId, session, text, controller.signal)
      }
      completed = true
      return { stopReason: 'end_turn' as const, finalReply }
    } catch (err) {
      if (err === cancelled) return { stopReason: 'cancelled' as const, finalReply: false }
      throw err
    } finally {
      if (intake) await memoryOwner?.complete(params.sessionId, intake.turn, intake.sourceIds, completed)
      session.turn = null
    }
  })

  peer.onRequest('session.cancel', async raw => {
    const params = raw as BackendToHostRequests['session.cancel']['params']
    sessions.get(params.sessionId)?.turn?.abort()
    return {}
  })

  peer.onRequest('session.steer', async raw => {
    const params = raw as BackendToHostRequests['session.steer']['params']
    const running = Boolean(sessions.get(params.sessionId)?.turn)
    return running ? { ok: true as const } : { ok: false as const, reason: 'idle' as const }
  })

  peer.onRequest('session.fork', async raw => {
    const params = raw as BackendToHostRequests['session.fork']['params']
    const source = sessions.get(params.sessionId)
    if (!source) return { ok: false as const, reason: 'missing' as const }
    const childId = `${SESSION_PREFIX}${randomUUID()}`
    openSession(childId, params.cwd ?? source.cwd)
    return { ok: true as const, sessionId: childId }
  })

  peer.onRequest('report.status', async () => ({ status: 'none' as const }))
  peer.onRequest('routing.bind', async () => ({}))
  peer.onRequest('routing.foreground', async () => ({}))
  peer.onRequest('routing.routeTask', async raw => {
    const params = raw as BackendToHostRequests['routing.routeTask']['params']
    if (ROUTE_DELAY_MS > 0) await new Promise(resolve => setTimeout(resolve, ROUTE_DELAY_MS))
    return {
      ok: true,
      provider: params.preferredProvider || 'fake',
      model: 'fake-pro',
    }
  })
}

if (typeof process.send === 'function') {
  await runFakeHost()
}
