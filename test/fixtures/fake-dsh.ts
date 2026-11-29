/**
 * Test double for `dsh --profile <name>`: a real ACP agent over stdio that plays fixed scripts,
 * so integration tests and the smoke run exercise the same bridge code as a real session.
 * Started as `node fake-dsh.ts --profile viva`. FAKE_DSH_DELAY_MS sets the pace (default 450 ms per step).
 * Like dsh, it connects to the stdio MCP servers a session declares and refuses the session when one fails.
 * It has no plugins, but answers the app's channels as they would: words sent mid-turn (viva-steer), the main
 * session's role (viva-routing, which it binds without routing anything) and the stream contract, the only way the
 * app shows what a turn says (viva-routing's assistant stream). Memory, steering and routing themselves are tested
 * with the real dsh and a fake model (test/fixtures/fake-llm.ts).
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import type { Agent, McpServer, PermissionOption, SessionConfigOption, SessionUpdate, ToolCall, ToolCallStatus, ToolKind } from '@agentclientprotocol/sdk'
import type { CommittedOutput } from '../../src/backend/assistant-stream.ts'
import { objectOf } from '../../src/shared/unknown-value.ts'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { startFakeMemoryOwner } from './fake-memory-owner.ts'
import { withoutHeaders } from '../../src/shared/request-routing/header.ts'

const memoryOwner = await startFakeMemoryOwner()

const STEP_MS = Number(process.env.FAKE_DSH_DELAY_MS ?? 450)
const ROUTE_DELAY_MS = Number(process.env.FAKE_DSH_ROUTE_DELAY_MS ?? 0)
const PIECE_CHARS = 3
const PIECE_RATIO = 1 / 12
const LONG_TASK = /长任务/
/** Asked for 格式演示, the answer is Markdown of every kind the window renders, plus what it must not run. */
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
/** As real dsh offers them (dsh-acp): English names, which the window shows in Chinese. */
const PERMISSION_OPTIONS: PermissionOption[] = [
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

function configOptions({ model, effort }: Pick<FakeSession, 'model' | 'effort'>): SessionConfigOption[] {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ group: 'fake', name: 'Fake', options: MODELS }] },
    {
      id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: effort,
      options: EFFORTS.map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })),
    },
  ]
}

function longAnswer() {
  const days = Array.from({ length: LONG_STEPS }, (_, i) => `${String(i + 1).padStart(2, '0')}. 第 ${i + 1} 份笔记：记录了当天的进展、遇到的阻塞和第二天的计划，其中有两条待办还没有关闭，需要在周会上确认负责人和截止时间。`)
  return [
    `长任务演示完成：一共读取了 ${LONG_STEPS} 份笔记。下面是逐份摘要，内容足够长，用来检查长回复时的滚动行为。`,
    '',
    ...days,
    '',
    '总结：大部分阻塞集中在接口联调和测试环境，建议下周优先处理；其余待办可以按原计划推进。',
  ].join('\n')
}

/** Connects to each declared stdio MCP server; any failure rejects the whole session, as in dsh. */
async function connectMcp(servers: McpServer[] = []) {
  const clients = new Map<string, Client>()
  for (const [index, server] of servers.entries()) {
    if ('type' in server) {
      if (server.type === 'http') continue
      throw new Error(`Invalid params: mcpServers[${index}] must use the scripted stdio transport`)
    }
    if (!path.isAbsolute(server.command)) throw new Error(`Invalid params: mcpServers[${index}].command must be an absolute path`)
    const client = new Client({ name: 'fake-dsh', version: '0.0.0' })
    const env = Object.fromEntries((server.env ?? []).map(({ name, value }) => [name, value]))
    try {
      await client.connect(new StdioClientTransport({ command: server.command, args: server.args ?? [], env, stderr: 'ignore' }))
      await client.listTools()
    } catch {
      await Promise.all([...clients.values()].map((c) => c.close()))
      throw new Error(`mcp-client(${server.name}): initial connection or tool synchronization failed`)
    }
    clients.set(server.name, client)
  }
  return clients
}

type FakeSession = { cwd: string, model: string, effort: string, turn: AbortController | null, mcp: Map<string, Client> }
const closeMcp = (session: FakeSession | undefined) => Promise.all([...(session?.mcp?.values() ?? [])].map((client) => client.close().catch(() => {})))

function createAgent(conn: AgentSideConnection): Agent {
  const sessions = new Map<string, FakeSession>()
  answerSteering(sessions)
  const shown = answerStream()

  const openSession = (sessionId: string, cwd: string, mcp: Map<string, Client>) => {
    const session: FakeSession = { cwd, model: MODELS[0].value, effort: 'high', turn: null, mcp }
    sessions.set(sessionId, session)
    return session
  }

  /** Helpers bound to one turn: every await honours cancellation. */
  function turnTools(sessionId: string, signal: AbortSignal) {
    const send = (update: SessionUpdate) => conn.sessionUpdate({ sessionId, update })
    const step = async (update: SessionUpdate, ratio = 1) => {
      await sleep(STEP_MS * ratio, signal)
      if (update.sessionUpdate === 'tool_call') shown.tool(sessionId)
      await send(update)
    }
    const stream = async (kind: 'agent_message_chunk' | 'agent_thought_chunk', text: string, size = PIECE_CHARS, ratio = PIECE_RATIO) => {
      await sleep(STEP_MS, signal)
      const attempt = await shown.start(sessionId, kind === 'agent_message_chunk' ? 'text' : 'reasoning')
      const live = attempt.signal ? AbortSignal.any([signal, attempt.signal]) : signal
      try {
        for (const piece of pieces(text, size)) {
          if (live.aborted) throw cancelled
          attempt.delta(piece)
          await send({ sessionUpdate: kind, content: { type: 'text', text: piece } })
          await sleep(STEP_MS * ratio, live)
        }
        await attempt.settle(text)
      } finally { await attempt.abandon() }
    }
    const tool = (toolCallId: string, title: string, kind: ToolKind, extra: Partial<ToolCall> = {}): SessionUpdate => ({ sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'in_progress', ...extra })
    const status = (toolCallId: string, value: ToolCallStatus): SessionUpdate => ({ sessionUpdate: 'tool_call_update', toolCallId, status: value })
    return { step, stream, tool, status }
  }

  async function defaultScript(sessionId: string, session: FakeSession, text: string, signal: AbortSignal) {
    const { step, stream, tool, status } = turnTools(sessionId, signal)
    const id = (name: string) => `${name}-${randomUUID()}`
    const [read, fetch, write] = [id('read'), id('fetch'), id('edit')]
    const model = MODELS.find((m) => m.value === session.model)!.name
    await stream('agent_thought_chunk', '先确认你要的结果，再看看工作区里有什么可以用的材料。')
    await step(tool(read, '读取工作区文件列表', 'read', { locations: [{ path: session.cwd }] }))
    await step(status(read, 'completed'))
    await step(tool(fetch, '查找相关资料', 'fetch', { rawInput: { url: `https://example.com/search?q=${encodeURIComponent(text.slice(0, 40))}` } }))
    await step(status(fetch, 'completed'))
    await stream('agent_message_chunk', `收到：「${text}」。这是测试用的假 dsh 的固定回复（模型 ${model}，推理强度 ${session.effort}）。思考和工具调用会出现在右侧「过程」里。`)
    // Like real dsh: the tool call carries the tool's name and arguments, the request only its id.
    const summary = path.join(session.cwd, 'summary.md')
    await step(tool(write, 'write', 'other', { status: 'pending', rawInput: { path: summary, content: '# 摘要' }, locations: [{ path: summary }] }))
    const decision = await conn.requestPermission({
      sessionId,
      toolCall: { toolCallId: write },
      options: PERMISSION_OPTIONS,
    })
    if (signal.aborted) throw cancelled
    const allowed = decision.outcome.outcome === 'selected' && decision.outcome.optionId === 'allow-once'
    await step(status(write, allowed ? 'completed' : 'failed'))
    await stream('agent_message_chunk', allowed ? '已写入 summary.md（假 dsh，没有真正写入磁盘）。' : '好的，没有写入。')
  }

  async function longScript(sessionId: string, session: FakeSession, signal: AbortSignal) {
    const { step, stream, tool, status } = turnTools(sessionId, signal)
    await stream('agent_thought_chunk', '这是一个长任务：逐份读取笔记，最后汇总。')
    for (let day = 1; day <= LONG_STEPS; day += 1) {
      const name = `day-${String(day).padStart(2, '0')}.md`
      const toolId = `read-${day}-${randomUUID()}`
      await step(tool(toolId, `读取 notes/${name}`, 'read', { locations: [{ path: path.join(session.cwd, 'notes', name) }] }), LONG_STEP_RATIO)
      await step(status(toolId, 'completed'), LONG_STEP_RATIO)
    }
    await stream('agent_message_chunk', longAnswer(), LONG_PIECE_CHARS, LONG_PIECE_RATIO)
  }

  const sessionOrThrow = (sessionId: string) => {
    const session = sessions.get(sessionId)
    if (!session) throw new Error(`unknown session: ${sessionId}`)
    return session
  }

  return {
    async initialize(params) {
      return {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: { image: true } },
        authMethods: [],
      }
    },
    async authenticate() {
      return {}
    },
    async newSession(params) {
      const sessionId = `${SESSION_PREFIX}${randomUUID()}`
      const mcp = await connectMcp(params.mcpServers)
      return { sessionId, configOptions: configOptions(openSession(sessionId, params.cwd, mcp)) }
    },
    /** Sessions of earlier fake processes can be resumed too, like dsh sessions across launches. */
    async resumeSession(params) {
      if (!params.sessionId.startsWith(SESSION_PREFIX)) throw new Error(`session is not resumable: ${params.sessionId}`)
      const mcp = await connectMcp(params.mcpServers)
      const existing = sessions.get(params.sessionId)
      await closeMcp(existing)
      const session = existing ? { ...existing, mcp } : openSession(params.sessionId, params.cwd, mcp)
      sessions.set(params.sessionId, session)
      return { configOptions: configOptions(session) }
    },
    async closeSession(params) {
      const session = sessions.get(params.sessionId)
      session?.turn?.abort()
      await closeMcp(session)
      sessions.delete(params.sessionId)
      return {}
    },
    async setSessionConfigOption(params) {
      const session = sessionOrThrow(params.sessionId)
      const field = params.configId === 'model' ? 'model' : params.configId === 'reasoning_effort' ? 'effort' : null
      if (!field) throw new Error(`unknown session config option: ${params.configId}`)
      const allowed = params.configId === 'model' ? MODELS.map((m) => m.value) : EFFORTS
      if (typeof params.value !== 'string' || !allowed.includes(params.value)) throw new Error(`unknown ${params.configId} option: ${params.value}`)
      session[field] = params.value
      return { configOptions: configOptions(session) }
    },
    async prompt(params) {
      const session = sessionOrThrow(params.sessionId)
      const controller = new AbortController()
      session.turn = controller
      const wireText = params.prompt.map((block) => block.type === 'text' ? block.text : '').join('\n')
      const intake = wireText ? await memoryOwner?.receive(params.sessionId, wireText).catch(() => undefined) : undefined
      const text = withoutHeaders(wireText)
      let completed = false
      // Pictures come as image blocks, base64; the answer says what came, so the smoke run can see they got here.
      const images = params.prompt.filter(block => block.type === 'image').filter(block => block.data && block.mimeType)
      try {
        if (images.length) await turnTools(params.sessionId, controller.signal).stream('agent_message_chunk', `看到了 ${images.length} 张图片（${images.map((i) => i.mimeType).join('、')}）`, PIECE_CHARS, PIECE_RATIO)
        else if (LONG_TASK.test(text)) await longScript(params.sessionId, session, controller.signal)
        else if (MARKDOWN_DEMO.test(text)) await turnTools(params.sessionId, controller.signal).stream('agent_message_chunk', MARKDOWN_ANSWER, LONG_PIECE_CHARS, LONG_PIECE_RATIO)
        else await defaultScript(params.sessionId, session, text, controller.signal)
        completed = true
        return { stopReason: 'end_turn' }
      } catch (err) {
        if (err === cancelled) return { stopReason: 'cancelled' }
        throw err
      } finally {
        if (intake) await memoryOwner?.complete(params.sessionId, intake.turn, intake.sourceIds, completed)
        session.turn = null
      }
    },
    async cancel(params) {
      sessions.get(params.sessionId)?.turn?.abort()
    },
  }
}

/**
 * Stands in for the viva-steer plugin (plugins/steer): words sent while a turn runs are taken, else the turn
 * is idle. The script does not change for them; the real plugin is tested with the real dsh.
 */
function answerSteering(sessions: ReadonlyMap<string, FakeSession>) {
  if (typeof process.send !== 'function') return
  process.channel?.unref?.()
  process.on('message', raw => {
    const message = objectOf(raw)
    if (message?.type !== 'steer' || typeof message.sessionId !== 'string') return
    const running = Boolean(sessions.get(message.sessionId)?.turn)
    process.send?.({ type: 'steer_result', id: message.id, ok: running, ...(running ? {} : { reason: 'idle' }) })
  })
}

/**
 * Stands in for the stream contract (plugins/routing/lib/assistant-stream.ts): each piece of text a script streams is
 * an attempt of its own, opened, filled and settled on the channel; a flush returns what was settled.
 */
function answerStream() {
  const bindings = new Map<string, { operation: string, messages: CommittedOutput[], finalReply: boolean }>()
  const send = (message: object) => { if (process.connected) process.send?.(message) }
  if (typeof process.send === 'function') {
    process.on('message', raw => {
      const message = objectOf(raw)
      if (message?.version !== 1) return
      if (message.type === 'routing_bind') send({ type: 'routing_bound', version: 1, id: message.id })
      if (message.type === 'routing_task_route') {
        const reply = () => send({
          type: 'routing_task_routed',
          version: 1,
          id: message.id,
          ok: true,
          provider: typeof message.preferredProvider === 'string' && message.preferredProvider ? message.preferredProvider : 'fake',
          model: 'fake-pro',
        })
        if (ROUTE_DELAY_MS > 0) setTimeout(reply, ROUTE_DELAY_MS)
        else reply()
      }
      if (message.type === 'assistant_stream_bind' && typeof message.sessionId === 'string' && typeof message.operation === 'string') {
        bindings.set(message.sessionId, { operation: message.operation, messages: [], finalReply: false })
        send({ type: 'assistant_stream_bound', version: 1, operation: message.operation })
      }
      if (message.type === 'assistant_stream_flush') {
        const binding = [...bindings.values()].find((entry) => entry.operation === message.operation)
        send({ type: 'assistant_stream_flushed', version: 1, operation: message.operation, messages: binding?.messages ?? [], finalReply: binding?.finalReply ?? false })
      }
    })
    process.channel?.unref?.()
    send({ type: 'assistant_stream_ready', version: 1 })
  }
  return {
    tool(sessionId: string) { const binding = bindings.get(sessionId); if (binding) binding.finalReply = false },
    async start(sessionId: string, blockType: 'text' | 'reasoning') {
      const binding = bindings.get(sessionId)
      if (!binding) return { signal: undefined, delta: (_text: string) => {}, settle: (_text: string) => {}, abandon: () => {} }
      const key = `${binding.operation}:${binding.messages.length + 1}`
      const base = { type: 'assistant_stream', version: 1, sessionId, operation: binding.operation, key }
      send({ ...base, kind: 'start' })
      return {
        signal: undefined,
        abandon: () => {},
        delta: (text: string) => send({ ...base, kind: 'delta', index: 0, blockType, text }),
        settle: async (text: string) => {
          const blocks = [{ type: blockType, text }]
          binding.messages = [...binding.messages, { key, blocks }]
          binding.finalReply = blockType === 'text' && Boolean(text.trim())
          send({ ...base, kind: 'settle', blocks })
        },
      }
    },
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)
new AgentSideConnection(createAgent, stream)
