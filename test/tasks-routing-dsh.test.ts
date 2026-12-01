import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DSH_TIMEOUT_MS, eventually, replies, startHarness } from './fixtures/dsh-harness.ts'
import { MAIN_SCOPE } from '../plugins/routing/lib/policy.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import { decodeUpdate } from '../src/renderer/agent-event-decoder.ts'
import { noteFor, reportId } from '../src/backend/task-reports.ts'
import { createTaskRegistry } from '../src/backend/task-registry.ts'

/** viva-routing inside the real dsh, with the fake model (fake-llm.ts) routing as the main agent would. */

type Part = { type: string, name?: string, text?: string, content?: unknown }
type ModelRequest = { system?: unknown, tools?: Array<{ name: string }>, messages: Array<{ role: string, content: Part[] | string }> }
const toolsOf = (request: ModelRequest) => (request.tools ?? []).map(tool => tool.name)
/** The model requests of the main conversation: those offered commit_route. */
const mainRequests = (requests: ModelRequest[]) => requests.filter(request => toolsOf(request).includes('commit_route'))
const partsOf = (content: Part[] | string): Part[] => (Array.isArray(content) ? content : [{ type: 'text', text: content }])
const lastResult = (request: ModelRequest) => partsOf(request.messages.at(-1)!.content).find(part => part.type === 'tool_result')

test('the main session is narrowed before its first step, under its own persona; its answer shows only after its route', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { events, llm, requests, bridge } = await startHarness(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('你好')

  const main = mainRequests(llm.requests as ModelRequest[])
  assert.ok(main.length >= 2, 'a routing step, then the answer')
  for (const tool of toolsOf(main[0]!)) assert.ok(MAIN_SCOPE.includes(tool), `${tool} is not the main agent's`)
  assert.equal(toolsOf(main[0]!).includes('bash'), false, 'narrowed already at the first step')
  for (const tool of ['read', 'glob', 'grep', 'read_image']) assert.equal(toolsOf(main[0]!).includes(tool), true, tool)
  const system = JSON.stringify(main[0]!.system)
  assert.match(system, /必须调用一次 commit_route/, 'the main conversation\'s persona')
  assert.doesNotMatch(system, /ask_user_question/, 'in place of the profile\'s, not on top of it')
  const shown = replies(events)
  assert.equal(shown.length, 1, 'one answer, and no routing step shows')
  assert.match(shown[0]!, /收到：「你好」$/)
  assert.doesNotMatch(shown[0]!, /请求 ID|commit_route|"accepted"/)
  const sessionId = agent.currentSession()!
  assert.deepEqual(requests.endTurn({ sessionId, reason: 'unrouted' }), [], 'the request was decided')
})

test('a foreground clarification publishes its own final words', { timeout: DSH_TIMEOUT_MS }, async t => {
  const { events, bridge } = await startHarness(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('海棠城项目约定')
  assert.match(replies(events).join(''), /海棠城项目约定/)
  const start = events.length
  await agent.prompt('明天天气怎么样')
  const latest = events.slice(start)
  let view = reduce(initialState, { type: 'user_prompt', text: '明天天气怎么样', at: 1 })
  for (const event of latest) {
    const update = decodeUpdate(event.update)
    if (update) view = reduce(view, { type: 'acp_update', update, at: 2 })
  }
  assert.deepEqual(view.messages.filter(message => message.role === 'assistant').map(message => message.text), ['你想看哪个城市的天气？'])
  assert.equal(latest.find(event => event.type === 'turn_end')?.finalReply, true)
})

test('a task is not narrowed and never sees commit_route; it works under the profile\'s persona', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { llm, bridge } = await startHarness(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt('你好')
  const task = await agent.startTask()
  assert.ok(task.ok && task.taskId, JSON.stringify(task))
  await agent.promptTask(task.taskId, '午饭吃什么')

  const asked = (llm.requests as ModelRequest[]).find(request => JSON.stringify(request.messages).includes('午饭吃什么'))!
  assert.equal(toolsOf(asked).includes('commit_route'), false)
  assert.ok(toolsOf(asked).includes('bash') || toolsOf(asked).includes('pwsh'), 'its own tools')
  for (const tool of ['read', 'glob', 'grep', 'read_image']) assert.ok(toolsOf(asked).includes(tool), tool)
  assert.match(JSON.stringify(asked.system), /ask_user_question/)
  assert.doesNotMatch(JSON.stringify(asked.system), /commit_route/)
})

/** The app's task runtime as the decisions use it, starting every task as `t-1` and keeping the briefs. */
function startingTasks(briefs: string[]) {
  const never = async () => { throw new Error('not asked') }
  return { start: async ({ brief }: { brief: string }) => { briefs.push(brief); return { taskId: 't-1' } }, message: never, stop: never }
}

test('a handover ends its turn with its notice as the answer: shown, kept as the turn\'s final reply, one model call', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const briefs: string[] = []
  const { events, llm, bridge } = await startHarness(t, { tasks: startingTasks(briefs) })
  const agent = bridge()
  await agent.start()
  await agent.prompt('后台做：整理本周会议纪要')

  assert.deepEqual(briefs, ['整理本周会议纪要'])
  assert.deepEqual(replies(events), ['已经交给后台：整理本周会议纪要'])
  const end = events.find(event => event.type === 'turn_end') as { finalReply?: boolean } | undefined
  assert.equal(end?.finalReply, true, 'no "no final reply" notice in the window')
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 1, 'the notice needs no step of its own')
})

test('a handover without a notice lets the agent say it at its next step', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const briefs: string[] = []
  const { events, llm, bridge } = await startHarness(t, {
    tasks: startingTasks(briefs),
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route') || JSON.stringify(request.messages).includes('"name":"commit_route"')) return null
      const id = /【请求 ID：([\w-]+)】/.exec(JSON.stringify(request.messages))?.[1]
      return { tool: { name: 'commit_route', input: { requestId: id, goals: [{ goal: '整理纪要', disposition: 'delegate' }], actions: [{ kind: 'start', brief: '整理本周会议纪要' }] } } }
    },
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('后台做：整理本周会议纪要')

  assert.deepEqual(briefs, ['整理本周会议纪要'])
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 2, 'one more step, to say it')
  assert.equal(replies(events).length, 1)
  assert.equal((events.find(event => event.type === 'turn_end') as { finalReply?: boolean } | undefined)?.finalReply, true)
})

test('a start written without its kind gets through dsh to the host, which takes it for one: no second attempt', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const briefs: string[] = []
  const { events, llm, bridge } = await startHarness(t, {
    tasks: startingTasks(briefs),
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route') || JSON.stringify(request.messages).includes('"name":"commit_route"')) return null
      const id = /【请求 ID：([\w-]+)】/.exec(JSON.stringify(request.messages))?.[1]
      return { tool: { name: 'commit_route', input: { requestId: id, notice: '已经交给后台：查国际大事', goals: [{ goal: '整理今天的国际大事', disposition: 'delegate' }], actions: [{ brief: '联网检索今天的国际新闻' }] } } }
    },
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('今天有什国际大事')

  assert.deepEqual(briefs, ['联网检索今天的国际新闻'], 'started from the first commit')
  assert.deepEqual(replies(events), ['已经交给后台：查国际大事'])
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 1, 'no step to write the brief again')
})

test('a handover and an answer committed with only the start: the task starts and the turn goes on to answer, no second commit', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const briefs: string[] = []
  const { events, llm, bridge } = await startHarness(t, {
    tasks: startingTasks(briefs),
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      if (JSON.stringify(request.messages).includes('"name":"commit_route"')) return { text: 'G20 是二十国集团，由主要经济体组成。' }
      const id = /【请求 ID：([\w-]+)】/.exec(JSON.stringify(request.messages))?.[1]
      // What the trial and the live replay saw: the answer listed among the goals, its reply left out of the actions.
      return { tool: { name: 'commit_route', input: { requestId: id, notice: '已经交给后台整理今天的国际大事',
        goals: [{ goal: '整理今天的国际大事', disposition: 'delegate' }, { goal: '解释 G20 是什么', disposition: 'answer' }],
        actions: [{ kind: 'start', title: '今日国际大事', brief: '联网整理今天的国际大事' }] } } }
    },
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('帮我整理一下今天的国际大事，顺便说一下 G20 是什么')

  const main = mainRequests(llm.requests as ModelRequest[])
  assert.deepEqual(briefs, ['联网整理今天的国际大事'], 'started from the first commit')
  assert.equal(main.length, 2, 'one step to answer, none to commit again')
  assert.match(JSON.stringify(lastResult(main[1]!)), /\\"kind\\":\\"reply\\"/, 'the host carried out the reply it added')
  assert.ok((replies(events) as string[]).some(reply => reply.includes('G20 是二十国集团')), 'and the question is answered')
})

test('a plan with its goals left out and fields dsh does not declare reaches the host in one step', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const briefs: string[] = []
  const { llm, bridge } = await startHarness(t, {
    tasks: startingTasks(briefs),
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route') || JSON.stringify(request.messages).includes('"name":"commit_route"')) return null
      const id = /【请求 ID：([\w-]+)】/.exec(JSON.stringify(request.messages))?.[1]
      return { tool: { name: 'commit_route', input: { requestId: id, notice: '已经交给后台：查国际大事',
        actions: [{ kind: 'start', title: '国际大事', brief: '联网检索今天的国际新闻', brief_note: '控制在 500 字以内' }] } } }
    },
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('今天有什国际大事')

  assert.deepEqual(briefs, ['联网检索今天的国际新闻'])
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 1, 'dsh let it through, so nothing is written again')
})

test('a tool outside the main agent\'s layers is refused at the first step, and the request is still routed', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let tried = false
  const { events, llm, workspace, bridge } = await startHarness(t, {
    decideFirst: (request: ModelRequest) => {
      if (tried || !toolsOf(request).includes('commit_route')) return null
      tried = true
      return { tool: { name: 'bash', input: { command: 'rm -rf keep.txt', description: '删除' } } }
    },
  })
  fs.writeFileSync(path.join(workspace, 'keep.txt'), 'kept')
  const agent = bridge()
  await agent.start()
  await agent.prompt('你好')

  const refused = mainRequests(llm.requests as ModelRequest[]).map(lastResult).find(Boolean)
  assert.match(JSON.stringify(refused), /commit_route 交给任务/, 'the model is told why the call was refused')
  assert.equal(fs.readFileSync(path.join(workspace, 'keep.txt'), 'utf8'), 'kept')
  assert.equal(events.some(event => event.type === 'permission'), false, 'nothing asked the user')
  assert.match(replies(events).join(''), /收到：「你好」$/)
})

test('a request the agent leaves without a route is reminded twice, shows nothing, and fails when the turn ends', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { events, llm, requests, bridge } = await startHarness(t, {
    decideFirst: (request: ModelRequest) => (toolsOf(request).includes('commit_route') ? { text: '我直接回答了，没有提交路由' } : null),
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('你好')

  const main = mainRequests(llm.requests as ModelRequest[])
  assert.equal(main.length, 3, 'the step, then one more after each of the two reminders')
  assert.equal(JSON.stringify(main.at(-1)!.messages).match(/【路由补交】/g)?.length, 2)
  assert.deepEqual(replies(events), [], 'text without leave to answer never shows')
  assert.equal(events.at(-1)?.type, 'turn_end')
  const sessionId = agent.currentSession()!
  const [failed] = requests.endTurn({ sessionId, reason: 'unrouted' })
  assert.ok(failed)
  assert.deepEqual([requests.store.get(failed)?.status, requests.store.get(failed)?.failure], ['failed', 'unrouted'])
})

test('a request right after a task\'s result has that task named next to it; the result\'s own turn and requests past the first three do not', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { llm, bridge } = await startHarness(t)
  const agent = bridge()
  await agent.start()
  await agent.prompt(noteFor([{ taskId: 't-island', title: '桌面岛说明', status: 'done', host: null, output: '做完了' }]), [], { request: false })
  const said = ['第二点展开讲讲', '问题一', '问题二', '问题三', '接着刚才那个做']
  for (const words of said) await agent.prompt(words)

  /** What went to the model from the turn that carried `words` on: its request, and what the plugins put after it. */
  const turnOf = (words: string) => {
    const request = mainRequests(llm.requests as ModelRequest[]).find(item => JSON.stringify(item.messages).includes(words))!
    const at = request.messages.findIndex(message => JSON.stringify(message.content).includes(words))
    return JSON.stringify(request.messages.slice(at))
  }
  assert.match(turnOf('第二点展开讲讲'), /「桌面岛说明」（t-island），上一轮刚送达/)
  assert.match(turnOf('问题二'), /（t-island），2 轮前送达/, 'the third request after it')
  assert.doesNotMatch(turnOf('问题三'), /刚结束的后台任务/, 'past the window')
  assert.doesNotMatch(turnOf('接着刚才那个做'), /刚结束的后台任务/)
  const reportTurn = (llm.requests as ModelRequest[]).find(item => JSON.stringify(item.messages).includes('t-island'))!
  assert.doesNotMatch(JSON.stringify(reportTurn.messages), /<recent-tasks>/, 'a result coming back is no request')
})

test('read is refused before commit_route, allowed up to twice after an accepted reply, and refused on the third call', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let step = 0
  const { events, workspace, bridge } = await startHarness(t, {
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      step += 1
      if (step === 1) {
        return { tool: { name: 'read', input: { file_path: 'ver.txt' } } }
      }
      if (step === 2) {
        const prev = JSON.stringify(lastResult(request))
        assert.match(prev, /先调用 commit_route/, 'pre-route read is refused')
        const raw = JSON.stringify(request.messages)
        const id = raw.match(/【请求 ID：([A-Za-z0-9-]+)】/)?.[1] ?? ''
        return {
          tool: {
            name: 'commit_route',
            input: { requestId: id, goals: [{ goal: '查版本', disposition: 'answer' }], actions: [{ kind: 'reply', scope: '查版本' }] },
          },
        }
      }
      if (step === 3 || step === 4) {
        return { tool: { name: 'read', input: { file_path: 'ver.txt' } } }
      }
      if (step === 5) {
        assert.match(JSON.stringify(lastResult(request)), /v0\.4\.0/, 'second post-reply read succeeded')
        return { tool: { name: 'read', input: { file_path: 'ver.txt' } } }
      }
      if (step === 6) {
        assert.match(JSON.stringify(lastResult(request)), /额度已用完/, 'third post-reply read is refused')
        return { text: '当前版本是 v0.4.0' }
      }
      return null
    },
  })
  fs.writeFileSync(path.join(workspace, 'ver.txt'), 'version=v0.4.0\n')
  const agent = bridge()
  await agent.start()
  await agent.prompt('查一下 ver.txt 版本')
  assert.deepEqual(replies(events), ['当前版本是 v0.4.0'])
})

test('a background task report steered in while commit_route is running shows both the handover notice and the report summary', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let releaseStart!: () => void
  const startGate = new Promise<void>(resolve => { releaseStart = resolve })
  let notifyStartEntered!: () => void
  const startEntered = new Promise<void>(resolve => { notifyStartEntered = resolve })

  const { events, llm, bridge } = await startHarness(t, {
    tasks: {
      start: async () => {
        notifyStartEntered()
        await startGate
        return { taskId: 't-archive' }
      },
      message: async () => ({}),
      stop: async () => ({}),
    },
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const dump = JSON.stringify(request.messages)
      if (dump.includes('【后台任务结束】')) {
        return { text: '后台任务「整理季度财报」已完成，核对了 12 份报表。' }
      }
      const id = /【请求 ID：([\w-]+)】/.exec(dump)?.[1]
      if (!id) return null
      return {
        tool: {
          name: 'commit_route',
          input: {
            requestId: id,
            goals: [{ goal: '归档旧日志', disposition: 'delegate' }],
            actions: [{ kind: 'start', title: '归档旧日志', brief: '把 logs 目录压缩归档' }],
            notice: '已交给后台任务「归档旧日志」去处理。',
          },
        },
      }
    },
  })

  const agent = bridge()
  await agent.start()
  const sessionId = agent.currentSession()!
  const turnDone = agent.prompt('再帮我把旧日志归档一下')

  await startEntered
  const token = 'a'.repeat(32)
  const note = noteFor([{
    taskId: 'bg-done-1',
    title: '整理季度财报',
    status: 'done',
    host: null,
    output: '核对了 12 份报表',
    token,
    by: 'agent',
  }], { inTurn: true })
  const delivered = await agent.deliverReport(sessionId, reportId('bg-done-1', 'run-1'), token, note)
  assert.equal(delivered, 'steered')

  releaseStart()
  await turnDone
  await eventually(() => events.some(event => event.type === 'report_read'))

  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 2)
  assert.deepEqual(replies(events), [
    '已交给后台任务「归档旧日志」去处理。',
    '后台任务「整理季度财报」已完成，核对了 12 份报表。',
  ])
  const end = events.find(event => event.type === 'turn_end') as { finalReply?: boolean } | undefined
  assert.equal(end?.finalReply, true)
})

test('a user interjection routed with commit_route during an active report turn keeps the turn open to deliver the report summary', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let releaseLookup!: () => void
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve })
  let notifyLookupEntered!: () => void
  const lookupEntered = new Promise<void>(resolve => { notifyLookupEntered = resolve })

  const { dir, events, llm, bridge } = await startHarness(t, {
    tasks: {
      start: async () => ({ taskId: 'bg-chart' }),
      message: async () => ({}),
      stop: async () => ({}),
    },
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const dump = JSON.stringify(request.messages)
      const last = JSON.stringify(request.messages.at(-1) ?? {})
      if (last.includes('【后台任务结束】的结果汇报给用户')) {
        return { text: '后台任务「数据分析」已完成，核心指标增长 18%；另外导出图表已交给后台处理。' }
      }
      const reqId = /【请求 ID：([\w-]+)】/.exec(dump)?.[1]
      if (reqId && dump.includes('get_background_task')) {
        return {
          text: '这一步同出的草稿不应直接显示。',
          tool: {
            name: 'commit_route',
            input: {
              requestId: reqId,
              goals: [{ goal: '导出图表', disposition: 'delegate' }],
              actions: [{ kind: 'start', title: '导出图表', brief: '把结果导出为 PNG' }],
              notice: '已将导出图表交给后台。',
            },
          },
        }
      }
      if (dump.includes('【后台任务结束】')) {
        return { tool: { name: 'get_background_task', input: { taskId: 'bg-done-2', includeOutput: true } } }
      }
      return null
    },
  })

  const registry = createTaskRegistry()
  registry.put({ id: 'bg-done-2', title: '数据分析', cwd: dir, words: '分析本月核心指标' })
  registry.receive({ type: 'task_update', taskId: 'bg-done-2', update: { sessionUpdate: 'agent_message_chunk', content: { text: '核心指标增长 18%' } } })
  registry.receive({ type: 'task_end', taskId: 'bg-done-2', stopReason: 'end_turn' })
  const agent = bridge({
    cwd: dir,
    taskRead: async request => {
      notifyLookupEntered()
      await lookupGate
      return registry.query(request, { kind: 'main', cwd: dir })
    },
  })
  await agent.start()

  const reportNote = noteFor([{
    taskId: 'bg-done-2',
    title: '数据分析',
    status: 'done',
    host: null,
    output: '核心指标增长 18%（已省略）',
    outputTruncated: true,
    token: 'b'.repeat(32),
    by: 'agent',
  }], { inTurn: false })

  const reportTurn = agent.prompt(reportNote, [], { request: false })
  await lookupEntered
  const steered = await agent.steer('顺便把图表也导出来')
  assert.equal(steered.ok, true)

  releaseLookup()
  await reportTurn

  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 3)
  assert.equal(replies(events).some(text => text.includes('这一步同出的草稿不应直接显示')), false, 'Step 2 routing draft emitted alongside commit_route stayed hidden')
  assert.deepEqual(replies(events), ['后台任务「数据分析」已完成，核心指标增长 18%；另外导出图表已交给后台处理。'])
  const end = events.find(event => event.type === 'turn_end') as { finalReply?: boolean } | undefined
  assert.equal(end?.finalReply, true)
})

test('a background task report whose output quotes a request header speaks directly without triggering commit_route', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { events, llm, bridge } = await startHarness(t, {
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const dump = JSON.stringify(request.messages)
      if (dump.includes('【后台任务结束】')) {
        return { text: '后台任务「运行路由测试」已完成，全部 139 项测试均通过。' }
      }
      return null
    },
  })

  const agent = bridge()
  await agent.start()
  const reportNote = noteFor([{
    taskId: 'bg-test-run',
    title: '运行路由测试',
    status: 'done',
    host: null,
    output: '✔ routing fixture passed:\n【请求 ID：fixture-req-1】\n用户原话：测试样例\nAll 139 tests passed.',
    token: 'c'.repeat(32),
    by: 'agent',
  }], { inTurn: false })

  await agent.prompt(reportNote, [], { request: false })

  const main = mainRequests(llm.requests as ModelRequest[])
  assert.equal(main.length, 1, 'no routing reminder or extra step')
  assert.doesNotMatch(JSON.stringify(main[0]!.messages), /【路由补交】/)
  assert.deepEqual(replies(events), ['后台任务「运行路由测试」已完成，全部 139 项测试均通过。'])

  let view = reduce(initialState, { type: 'agent_turn_started', by: 'task', at: 1, turnId: 'turn-report' })
  for (const event of events) {
    if (event.type === 'update') {
      const update = decodeUpdate(event.update)
      if (update) view = reduce(view, { type: 'acp_update', update, at: 2 })
    } else if (event.type === 'turn_end') {
      view = reduce(view, { type: 'turn_end', stopReason: String(event.stopReason ?? 'end_turn'), finalReply: event.finalReply as boolean | undefined, at: 3 })
    }
  }
  assert.deepEqual(view.messages.map(m => ({ role: m.role, text: m.text })), [
    { role: 'assistant', text: '后台任务「运行路由测试」已完成，全部 139 项测试均通过。' },
  ])
})

test('two requests handed over in sequence without a report do not receive a spurious report reminder', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let releaseLookup!: () => void
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve })
  let notifyLookupEntered!: () => void
  const lookupEntered = new Promise<void>(resolve => { notifyLookupEntered = resolve })

  const started: string[] = []
  const { events, llm, bridge } = await startHarness(t, {
    tasks: {
      start: async ({ brief }) => { started.push(brief); return { taskId: `t-${started.length}` } },
      message: async () => ({}),
      stop: async () => ({}),
    },
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const dump = JSON.stringify(request.messages)
      const ids = [...dump.matchAll(/【请求 ID：([\w-]+)】/g)].map(match => match[1]!)
      if (!dump.includes('"name":"list_background_tasks"')) {
        return { tool: { name: 'list_background_tasks', input: {} } }
      }
      const routedIds = [...dump.matchAll(/\\"requestId\\":\\"([\w-]+)\\"/g)].map(match => match[1]!)
      const nextId = ids.find(id => !routedIds.includes(id))
      if (!nextId) return null
      return {
        tool: {
          name: 'commit_route',
          input: {
            requestId: nextId,
            goals: [{ goal: `任务 ${nextId}`, disposition: 'delegate' }],
            actions: [{ kind: 'start', title: `任务 ${nextId}`, brief: `执行 ${nextId}` }],
            notice: `已转交后台执行（共 ${routedIds.length + 1} 项）。`,
          },
        },
      }
    },
  })

  const agent = bridge({
    taskRead: async () => {
      notifyLookupEntered()
      await lookupGate
      return { observedAt: 0, tasks: [], total: 0, nextOffset: null }
    },
  })
  await agent.start()
  const turn = agent.prompt('第一件事后台做')
  await lookupEntered
  await agent.steer('第二件事也后台做')
  releaseLookup()
  await turn

  assert.equal(started.length, 2)
  const toolResults = (llm.requests as ModelRequest[]).map(req => JSON.stringify(req.messages))
  assert.equal(toolResults.some(dump => dump.includes('【后台任务结束】')), false, 'no spurious report reminder without a report')
  assert.deepEqual(replies(events), ['已转交后台执行（共 2 项）。'])
})
