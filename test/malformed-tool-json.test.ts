import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { resolveRetryPolicy, type LlmFailure } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import {
  DEFAULT_MAX_MALFORMED_RETRIES,
  installMalformedResponseFallbackRetry,
  isPolicyHandlingMalformedResponse,
} from '../plugins/host/lib/malformed-retry.ts'
import { decodeUpdate } from '../src/renderer/agent-event-decoder.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import { DSH_TIMEOUT_MS, eventually, replies, startHarness } from './fixtures/dsh-harness.ts'
import { DEMO_SERVER } from './fixtures/fake-llm.ts'
import { recordingActions } from './fixtures/recording-config.ts'

type ModelRequest = {
  tools?: Array<{ name: string }>
  messages: Array<{ role: string, content: unknown }>
}

const toolsOf = (request: ModelRequest) => (request.tools ?? []).map(tool => tool.name)
const mainRequests = (requests: ModelRequest[]) => requests.filter(request => toolsOf(request).includes('commit_route'))

test('isPolicyHandlingMalformedResponse delegates whenever provider retryPolicy governs MALFORMED_RESPONSE or disables retries', () => {
  assert.equal(isPolicyHandlingMalformedResponse(undefined), false)
  const defaultNormal = resolveRetryPolicy(undefined, 'test.default')
  assert.equal(isPolicyHandlingMalformedResponse(defaultNormal), false)

  const disabledNormal = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'test.disabled')
  assert.equal(isPolicyHandlingMalformedResponse(disabledNormal), true)

  const explicitMalformed = resolveRetryPolicy({
    mode: 'normal',
    maxRetries: 1,
    retryableCodes: ['MALFORMED_RESPONSE'],
  }, 'test.explicit')
  assert.equal(isPolicyHandlingMalformedResponse(explicitMalformed), true)

  const alwaysPolicy = resolveRetryPolicy({ mode: 'always' }, 'test.always')
  assert.equal(isPolicyHandlingMalformedResponse(alwaysPolicy), true)
})

test('MALFORMED_RESPONSE fallback composes with dsh-llm-retry across both registration orders, HMR remount, cancellation, and subagents', async () => {
  for (const order of ['llm-retry-first', 'host-first'] as const) {
    const ctx = new Context()
    ctx.provide('agents')
    ctx.provide('sessionProjections')

    // Minimal projection harness matching dsh-llm-retry's stateOf(session) contract:
    const states = new WeakMap<object, unknown>()
    const listeners: Array<{ key: string, init: () => unknown, apply: (state: unknown, event: { type: string, data: unknown }) => unknown }> = []
    Object.assign(ctx, {
      agents: {},
      sessionProjections: {
        register: async (def: { key: string, init: () => unknown, apply: (state: unknown, event: { type: string, data: unknown }) => unknown }) => {
          listeners.push(def)
          return {
            stateOf(session: object) {
              if (!states.has(session)) states.set(session, def.init())
              return states.get(session)
            },
          }
        },
      },
    })

    const makeAgent = () => {
      const session = {
        append(type: string, data: unknown) {
          for (const def of listeners) {
            const prev = states.has(session) ? states.get(session) : def.init()
            states.set(session, def.apply(prev, { type, data }))
          }
          return { seq: 1 }
        },
      }
      return { session } as unknown as Agent
    }

    const mountHost = () => ctx.plugin(inner => {
      installMalformedResponseFallbackRetry(inner, { initialDelayMs: 0, maxDelayMs: 0 })
    })

    let hostFork: ReturnType<typeof mountHost>
    if (order === 'llm-retry-first') {
      ctx.plugin(llmRetry)
      hostFork = mountHost()
    } else {
      hostFork = mountHost()
      ctx.plugin(llmRetry)
    }
    await new Promise(resolve => setImmediate(resolve))

    const dispatchError = (
      agent: Agent,
      turn: number,
      step: number,
      failure: LlmFailure,
      retryPolicy = resolveRetryPolicy({ mode: 'normal', backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } }, 'test'),
      signal = new AbortController().signal,
    ) => ctx.waterfall(
      'agent/request-error',
      { agent, turn, step, provider: 'deepseek-official', failure, retryPolicy, signal },
      () => Promise.resolve<RequestErrorAction>(undefined),
    )

    const malformed: LlmFailure = { code: 'MALFORMED_RESPONSE', message: 'tool input is invalid JSON' }
    const subagent = makeAgent() // Not registered in viva-host `sessions`, simulating an in-process child subagent

    // 1. Default normal policy: retries exactly twice on (turn=1, step=1), then stops:
    assert.deepEqual(await dispatchError(subagent, 1, 1, malformed), { kind: 'retry' }, `${order}: retry 1`)
    assert.deepEqual(await dispatchError(subagent, 1, 1, malformed), { kind: 'retry' }, `${order}: retry 2`)
    assert.equal(await dispatchError(subagent, 1, 1, malformed), undefined, `${order}: exhausted at ${DEFAULT_MAX_MALFORMED_RETRIES}`)

    // 2. Advancing to step=2 resets the counter cleanly:
    assert.deepEqual(await dispatchError(subagent, 1, 2, malformed), { kind: 'retry' }, `${order}: fresh step retry 1`)

    // 3. Explicit provider normal policy owning MALFORMED_RESPONSE (maxRetries: 1) is NOT extended by Viva:
    const ownedPolicy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: ['MALFORMED_RESPONSE'],
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }, 'test.owned')
    const ownedAgent = makeAgent()
    assert.deepEqual(await dispatchError(ownedAgent, 1, 1, malformed, ownedPolicy), { kind: 'retry' }, `${order}: provider retry 1`)
    assert.equal(await dispatchError(ownedAgent, 1, 1, malformed, ownedPolicy), undefined, `${order}: no extra Viva retries after provider exhaustion`)

    // 4. Disabled retries (maxRetries: 0): zero retries:
    const zeroPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'test.zero')
    assert.equal(await dispatchError(makeAgent(), 1, 1, malformed, zeroPolicy), undefined, `${order}: respects maxRetries=0`)

    // 5. Always policy: delegated cleanly without Viva interference:
    const alwaysPolicy = resolveRetryPolicy({
      mode: 'always',
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }, 'test.always')
    assert.deepEqual(await dispatchError(makeAgent(), 1, 1, malformed, alwaysPolicy), { kind: 'retry' }, `${order}: always delegates`)

    // 6. Non-MALFORMED_RESPONSE code not in retryableCodes: zero retries:
    assert.equal(await dispatchError(makeAgent(), 1, 1, { code: 'AUTH', message: 'bad key' }), undefined, `${order}: ignores AUTH`)

    // 7. HMR remount disposes old listener cleanly and installs a single active listener:
    await hostFork.dispose()
    hostFork = mountHost()
    await new Promise(resolve => setImmediate(resolve))
    const hmrAgent = makeAgent()
    assert.deepEqual(await dispatchError(hmrAgent, 2, 1, malformed), { kind: 'retry' })
    assert.deepEqual(await dispatchError(hmrAgent, 2, 1, malformed), { kind: 'retry' })
    assert.equal(await dispatchError(hmrAgent, 2, 1, malformed), undefined)

    // 8. Aborted caller signal during backoff resolves to undefined without throwing:
    await hostFork.dispose()
    const slowFork = ctx.plugin(inner => {
      installMalformedResponseFallbackRetry(inner, { initialDelayMs: 5_000, maxDelayMs: 5_000 })
    })
    await new Promise(resolve => setImmediate(resolve))
    const abortCtrl = new AbortController()
    const pendingAbort = dispatchError(makeAgent(), 3, 1, malformed, undefined, abortCtrl.signal)
    abortCtrl.abort(new Error('user cancelled'))
    assert.equal(await pendingAbort, undefined)

    // 9. Disposing plugin during backoff aborts only its own wait and leaves caller signal untouched:
    const callerCtrl = new AbortController()
    const pendingDispose = dispatchError(makeAgent(), 3, 2, malformed, undefined, callerCtrl.signal)
    await slowFork.dispose()
    assert.equal(await pendingDispose, undefined)
    assert.equal(callerCtrl.signal.aborted, false)
  }
})

test('real DSH: partial text + valid sibling call + malformed tool JSON retracts draft, executes zero tools on failed attempt, and succeeds on same-step retry', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  let step2Attempts = 0
  const { events, llm, workspace, bridge } = await startHarness(t, {
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const serialized = JSON.stringify(request.messages)
      // Step 1: commit a reply route so the output gate is open on Step 2!
      if (!serialized.includes('"name":"commit_route"')) {
        const id = /【请求 ID：([\w-]+)】/.exec(serialized)?.[1]
        return {
          tool: {
            name: 'commit_route',
            input: {
              requestId: id,
              goals: [{ goal: '查看版本文件并回答', disposition: 'answer' }],
              actions: [{ kind: 'reply', scope: '查看版本文件并回答' }],
            },
          },
        }
      }
      // Step 2 (before any read result):
      if (!serialized.includes('"name":"read"')) {
        step2Attempts += 1
        if (step2Attempts === 1) {
          // Stream visible draft text + a valid sibling `read` + a malformed JSON `read`:
          return {
            text: '错误草稿半截正文',
            rawTools: [
              { name: 'read', partialJson: JSON.stringify({ file_path: 'first.txt' }) },
              { name: 'read', partialJson: '{"file_path":"broken-unclosed' },
            ],
          }
        }
        // Retry of Step 2: read both files (proving neither of the 2 peek grants was burned by failed attempt 1!):
        return {
          rawTools: [
            { name: 'read', partialJson: JSON.stringify({ file_path: 'first.txt' }) },
            { name: 'read', partialJson: JSON.stringify({ file_path: 'second.txt' }) },
          ],
        }
      }
      return { text: '正式回答：两份文件均已读取成功。' }
    },
  })
  fs.writeFileSync(path.join(workspace, 'first.txt'), 'alpha')
  fs.writeFileSync(path.join(workspace, 'second.txt'), 'beta')

  const agent = bridge()
  await agent.start()
  await agent.prompt('帮我看下两个文件')

  assert.equal(step2Attempts, 2, 'Step 2 retried once in place after INVALID_TOOL_ARGUMENTS')
  const toolCalls = events.filter(event => objectUpdateKind(event) === 'tool_call')
  // 1 commit_route + 2 reads from attempt 2 = 3 tool calls total; 0 from failed attempt 1!
  assert.equal(toolCalls.length, 3, 'failed attempt dispatched zero sibling tool calls')

  // Replay all updates through renderer state reducer to verify provisional draft retraction:
  let view = reduce(initialState, { type: 'user_prompt', text: '帮我看下两个文件', at: 1 })
  for (const event of events) {
    const update = decodeUpdate(event.update)
    if (update) view = reduce(view, { type: 'acp_update', update, at: 2 })
  }
  const assistantTexts = view.messages.filter(m => m.role === 'assistant').map(m => m.text)
  assert.deepEqual(assistantTexts, ['正式回答：两份文件均已读取成功。'])
  assert.equal(JSON.stringify(assistantTexts).includes('错误草稿半截正文'), false)
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length, 4)

  for (const configuredRetries of [undefined, 3]) {
    let exhaustAttempts = 0
    const { events: exhaustEvents, bridge: exhaustBridge, profileDir } = await startHarness(t, {
      decideFirst: (request: ModelRequest) => {
        if (!toolsOf(request).includes('commit_route')) return null
        const serialized = JSON.stringify(request.messages)
        if (!serialized.includes('"name":"commit_route"')) {
          const id = /【请求 ID：([\w-]+)】/.exec(serialized)?.[1]
          return {
            tool: {
              name: 'commit_route',
              input: {
                requestId: id,
                goals: [{ goal: '回答', disposition: 'answer' }],
                actions: [{ kind: 'reply', scope: '回答' }],
              },
            },
          }
        }
        exhaustAttempts += 1
        return {
          text: `被撤回草稿#${exhaustAttempts}`,
          rawTools: [{ name: 'read', partialJson: '{"file_path":"still-broken' }],
        }
      },
    })
    if (configuredRetries !== undefined) {
      fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), JSON.stringify([{
        id: 'llm-deepseek',
        config: { retryPolicy: { mode: 'normal', maxRetries: configuredRetries,
          backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } } },
      }]))
    }
    const agent2 = exhaustBridge()
    await agent2.start()
    await agent2.prompt('连续坏 JSON 测试')
    assert.equal(exhaustAttempts, 1 + (configuredRetries ?? DEFAULT_MAX_MALFORMED_RETRIES))
    assert.equal(exhaustEvents.some(e => e.type === 'error'), true, 'turn settles with an error event after exhausting provider retries')
    let exhaustView = reduce(initialState, { type: 'user_prompt', text: '连续坏 JSON 测试', at: 1 })
    for (const event of exhaustEvents) {
      const update = decodeUpdate(event.update)
      if (update) exhaustView = reduce(exhaustView, { type: 'acp_update', update, at: 2 })
    }
    assert.deepEqual(exhaustView.messages.filter(m => m.role === 'assistant').map(m => m.text), [])
  }
})

test('real DSH: invalid viva_mcp_add arguments fail pre-execute without prompting permission or consuming app_action grant, then valid retry prompts once and executes once', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const { added, actions } = recordingActions()
  let mcpAttempts = 0
  const { events, bridge } = await startHarness(t, {
    configActions: actions,
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const serialized = JSON.stringify(request.messages)
      if (!serialized.includes('"name":"commit_route"')) {
        const id = /【请求 ID：([\w-]+)】/.exec(serialized)?.[1]
        return {
          tool: {
            name: 'commit_route',
            input: {
              requestId: id,
              goals: [{ goal: '接入演示 MCP', disposition: 'app_operation' }],
              actions: [{ kind: 'app_action', operation: 'viva_mcp_add' }],
            },
          },
        }
      }
      if (mcpAttempts === 0) {
        mcpAttempts += 1
        // Missing required `command`, and `args` wrongly passed as string instead of array:
        return { tool: { name: 'viva_mcp_add', input: { name: DEMO_SERVER.name, args: 'demo-mcp.js' } } }
      }
      if (mcpAttempts === 1) {
        mcpAttempts += 1
        return { tool: { name: 'viva_mcp_add', input: { ...DEMO_SERVER, secrets: [] } } }
      }
      return { text: '演示服务已接入完成。' }
    },
  })

  const agent = bridge()
  await agent.start()

  const turn = agent.prompt('帮我接入演示服务')
  const card = await eventually(() => events.find(event => event.type === 'permission'))
  assert.ok(card && typeof card.requestId === 'string', 'valid retry still prompts approval')
  assert.equal(events.filter(event => event.type === 'permission').length, 1, 'bad call triggered zero approval cards')
  assert.equal(added.length, 0, 'not executed before approval')

  agent.respondPermission(card.requestId, 'allow-once')
  await turn

  assert.equal(events.filter(event => event.type === 'permission').length, 1, 'exactly one approval card overall')
  assert.equal(added.length, 1, 'executed exactly once after valid retry')
  assert.equal(added[0]?.[0].name, DEMO_SERVER.name)
  assert.deepEqual(replies(events), ['演示服务已接入完成。'])
})

test('real DSH: commit_route accepts stringified/single-object/optional-null inputs in one step while rejecting malformed text without task side effects', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const started: string[] = []
  const stopped: string[] = []
  const messaged: string[] = []
  let mode: 'normalized-ok' | 'malformed-text' = 'normalized-ok'
  let malformedTried = false

  const { events, llm, bridge } = await startHarness(t, {
    tasks: {
      start: async ({ brief }) => { started.push(brief); return { taskId: 't-started' } },
      message: async (taskId, text) => { messaged.push(`${taskId}:${text}`); return {} },
      stop: async (taskId) => { stopped.push(taskId); return {} },
    },
    decideFirst: (request: ModelRequest) => {
      if (!toolsOf(request).includes('commit_route')) return null
      const serialized = JSON.stringify(request.messages)
      const allIds = [...serialized.matchAll(/【请求 ID：([\w-]+)】/g)].map(m => m[1])
      const id = allIds.at(-1)
      const currentAccepted = Boolean(id && serialized.includes(`\\"accepted\\":true,\\"requestId\\":\\"${id}\\"`))
      if (mode === 'normalized-ok') {
        if (currentAccepted) return { text: '已经交给后台整理纪要。' }
        return {
          tool: {
            name: 'commit_route',
            input: {
              requestId: id,
              notice: null,
              goals: { goal: '整理纪要', disposition: 'delegate' },
              actions: JSON.stringify([{ kind: 'start', title: null, brief: '整理本周会议纪要' }]),
            },
          },
        }
      }
      if (!malformedTried) {
        malformedTried = true
        return {
          tool: {
            name: 'commit_route',
            input: {
              requestId: id,
              goals: [
                { goal: 'prepare report', disposition: 'delegate' },
                { goal: 'stop or append', disposition: 'stop_task' },
              ],
              actions: [{ kind: 'start', brief: 'prepare report', taskId: 't1', text: { body: 'append data' } }],
            },
          },
        }
      }
      if (!currentAccepted) {
        return {
          tool: {
            name: 'commit_route',
            input: {
              requestId: id,
              goals: [{ goal: '说明参数已修正', disposition: 'answer' }],
              actions: [{ kind: 'reply', scope: '说明参数已修正' }],
            },
          },
        }
      }
      return { text: '已拦截错误路由并正常回复。' }
    },
  })

  const agent = bridge()
  await agent.start()

  // Turn 1: stringified actions + single-object goals + notice:null + title:null succeeds on first submission (notice omitted -> 1 follow-up text step):
  await agent.prompt('后台做：整理本周会议纪要')
  assert.deepEqual(started, ['整理本周会议纪要'])
  assert.deepEqual(stopped, [])
  assert.deepEqual(messaged, [])

  // Turn 2: malformed `text: { body: 'append data' }` is rejected by DSH schema validation with ZERO task side effects:
  started.length = 0
  mode = 'malformed-text'
  const beforeReqs = mainRequests(llm.requests as ModelRequest[]).length
  await agent.prompt('处理第二个复杂请求')
  assert.deepEqual(started, [], 'malformed commit_route must not start a task')
  assert.deepEqual(stopped, [], 'malformed text must never be split into stop(t1)')
  assert.deepEqual(messaged, [], 'malformed text must not message a task')
  assert.equal(mainRequests(llm.requests as ModelRequest[]).length - beforeReqs, 3, 'rejected bad commit_route, accepted valid commit_route, then answered')
  assert.equal(replies(events).at(-1), '已拦截错误路由并正常回复。')
})

function objectUpdateKind(event: { [field: string]: unknown }): string | undefined {
  const update = event.update
  return update && typeof update === 'object' ? (update as { sessionUpdate?: string }).sessionUpdate : undefined
}
