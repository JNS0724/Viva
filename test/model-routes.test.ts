import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { modelValue, piAiProviders, providerEnv, type Provider } from '../src/backend/model-providers.ts'
import { requestsIn } from '../src/shared/request-routing/header.ts'
import { DSH_TIMEOUT_MS, eventually, replies, startHarness } from './fixtures/dsh-harness.ts'
import { OPENAI_REPLY, routeDelta, startFakeOpenAi } from './fixtures/fake-openai.js'

/** Providers the user adds besides DeepSeek, served by the real dsh through the profile the app writes. */

const GATEWAY_KEY = 'sk-gateway-0000000000abcd'

type AgentInfo = { models: Array<{ group: string, name: string }>, modelValue: string }
type Request = { model: string, messages: unknown, max_tokens?: number }

test('without a DeepSeek key the added provider is the only model, sessions start on it, and memory rides along', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  // Sized and reading pictures (my-agent-workspace#9): dsh takes these fields of the profile as they are written.
  const gateway = (llm: { url: string }): Provider => ({
    id: 'custom-gateway', name: '公司网关', api: 'anthropic-messages', baseURL: llm.url, key: GATEWAY_KEY,
    models: [{ id: 'gw-model', contextWindow: 131072, maxTokens: 8192, image: true }],
  })
  const { llm, events, bridge } = await startHarness(t, {
    // The harness hands over its fake LLM as an object (dsh-harness.js); its address is what the route needs.
    models: (fake: object) => ({ providers: piAiProviders([gateway(fake as { url: string })]), deepseek: false, defaultModel: { provider: 'custom-gateway', model: 'gw-model' } }),
    env: { DEEPSEEK_API_KEY: '', ...providerEnv([gateway({ url: '' })]) },
  })
  const agent = bridge()

  const info: AgentInfo = await agent.start()
  assert.deepEqual(info.models.map(({ group, name }) => [group, name]), [['公司网关', 'gw-model']], 'DeepSeek is not offered without a key')
  assert.equal(info.modelValue, modelValue({ provider: 'custom-gateway', model: 'gw-model' }))

  await agent.prompt('你好')
  assert.deepEqual(events.filter((event: { type: string }) => event.type === 'error'), [])
  const request = llm.requests.at(-1) as Request | undefined
  assert.ok(request, 'the gateway was asked')
  assert.equal(request.model, 'gw-model')
  assert.ok(request.max_tokens && request.max_tokens <= 8192, `the max output set reaches the request: ${request.max_tokens}`)
  assert.match(JSON.stringify(request.messages), /【今天】/, 'the memory plugin adds its context whatever the model')
})

test('an OpenAI-compatible provider sits beside DeepSeek and answers once picked, with its key', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const openai = await startFakeOpenAi()
  const provider: Provider = { id: 'custom-openai', name: 'OpenAI 兼容', api: 'openai-completions', baseURL: openai.url, models: [{ id: 'oa-model' }], key: GATEWAY_KEY }
  const { llm, events, bridge, defer } = await startHarness(t, {
    models: () => ({ providers: piAiProviders([provider]), deepseek: true, defaultModel: null }),
    env: providerEnv([provider]),
  })
  defer(() => openai.close())
  const agent = bridge()

  const info: AgentInfo = await agent.start()
  assert.deepEqual([...new Set(info.models.map((model) => model.group))].sort(), ['DeepSeek API', 'OpenAI 兼容'])
  const picked: AgentInfo = await agent.setConfig('model', modelValue({ provider: 'custom-openai', model: 'oa-model' }))
  assert.equal(picked.modelValue, modelValue({ provider: 'custom-openai', model: 'oa-model' }))

  const before = llm.requests.length
  await agent.prompt('你好')
  assert.deepEqual(events.filter((event: { type: string }) => event.type === 'error'), [])
  assert.equal(replies(events).join(''), OPENAI_REPLY)
  const call = ['/v1/chat/completions', `Bearer ${GATEWAY_KEY}`, 'oa-model']
  assert.deepEqual(openai.requests.map(({ path, authorization, body }) => [path, authorization, (body as { model?: string }).model]),
    [call, call], 'the route, then the answer')
  assert.equal(llm.requests.length, before, 'nothing went to DeepSeek')
})

test('the OpenAI Responses transport retries through the independent owner boundary', { timeout: DSH_TIMEOUT_MS }, async t => {
  const paths: string[] = []
  const server = createServer((request, response) => {
    request.on('end', () => {
      paths.push(request.url ?? '')
      response.writeHead(paths.length === 1 ? 503 : 400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Fixture asks the SDK to retry once' } }))
    })
    request.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  t.after(() => { server.closeAllConnections(); server.close() })
  const provider: Provider = { id: 'custom-responses', name: 'Responses API', api: 'openai-responses',
    baseURL: `http://127.0.0.1:${address.port}/v1`, models: [{ id: 'oa-model' }], key: GATEWAY_KEY }
  const { bridge } = await startHarness(t, {
    models: () => ({ providers: piAiProviders([provider]), deepseek: false, defaultModel: { provider: provider.id, model: 'oa-model' } }),
    env: { DEEPSEEK_API_KEY: '', ...providerEnv([provider]) },
  })
  const agent = bridge()
  await agent.start()
  await agent.prompt('Request using recalled memory')
  assert.equal(agent.memory.ready(), true)
  assert.ok(paths.length >= 2, 'the provider retries the transient response')
  assert.ok(paths.every(value => value === '/v1/responses'))
})

test('background tasks avoid the foreground model across a multi-model custom provider and auto-upgrade to a vision model on read_image', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  // 1x1 transparent PNG
  const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  )
  const hitModels: string[] = []
  let visionSawImage = false

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) {
        res.writeHead(404).end('{}')
        return
      }
      const body = JSON.parse(raw) as {
        model: string
        messages?: Array<{ role: string, content?: unknown, tool_calls?: Array<{ function?: { name?: string } }> }>
        tools?: Array<{ function?: { name?: string } }>
      }
      hitModels.push(body.model)

      const writeSse = (delta: object, finish: string) => {
        const frame = (choices: unknown[], extra: object = {}) =>
          res.write(`data: ${JSON.stringify({ id: 'cmpl-pool', object: 'chat.completion.chunk', created: 1, model: body.model, choices, ...extra })}\n\n`)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        frame([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])
        frame([{ index: 0, delta, finish_reason: null }])
        frame([{ index: 0, delta: {}, finish_reason: finish }])
        frame([], { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })
        res.end('data: [DONE]\n\n')
      }

      const routed = routeDelta(body)
      if (routed) return writeSse(routed, 'tool_calls')

      const messages = body.messages ?? []
      const allText = JSON.stringify(messages)
      const wantsImageInspection = allText.includes('INSPECT_DOT_PNG')
      const hasImagePayload = allText.includes('image_url')
      if (hasImagePayload && body.model === 'm-vision') visionSawImage = true

      if (wantsImageInspection && !hasImagePayload) {
        const callCount = messages.filter(m => m.role === 'tool').length
        if (callCount < 2) {
          return writeSse({
            tool_calls: [{
              index: 0,
              id: `call_img_${callCount + 1}`,
              type: 'function',
              function: { name: 'read_image', arguments: JSON.stringify({ file_path: 'dot.png' }) },
            }],
          }, 'tool_calls')
        }
      }

      writeSse({ content: `handled-by-${body.model}` }, 'stop')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  t.after(() => { server.closeAllConnections(); server.close() })

  const provider: Provider = {
    id: 'custom-pool',
    name: 'Pool Gateway',
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    key: GATEWAY_KEY,
    models: [
      { id: 'm-main' },
      { id: 'm-worker' },
      { id: 'm-vision', image: true },
    ],
  }
  const { workspace, events, bridge } = await startHarness(t, {
    models: () => ({
      providers: piAiProviders([provider]),
      deepseek: false,
      defaultModel: { provider: provider.id, model: 'm-main' },
    }),
    env: { DEEPSEEK_API_KEY: '', ...providerEnv([provider]) },
  })
  fs.writeFileSync(path.join(workspace, 'dot.png'), ONE_PIXEL_PNG)

  const agent = bridge()
  await agent.start()

  // 1. Main conversation stays pinned to m-main.
  await agent.prompt('你好')
  assert.ok(hitModels.slice(0, 2).every(m => m === 'm-main'), `main conversation used ${hitModels.join(', ')}`)

  // 2. First background task avoids m-main (lands on m-worker), calls read_image('dot.png'),
  //    triggers automatic session upgrade to m-vision, and reads the image on m-vision!
  const beforeTask = hitModels.length
  const started = await agent.startTask()
  assert.equal(started.ok, true)
  if (!started.ok) return
  await agent.promptTask(started.taskId, 'INSPECT_DOT_PNG')

  const taskModels = hitModels.slice(beforeTask)
  assert.equal(taskModels[0], 'm-worker', `task initially picked idle peer m-worker rather than foreground m-main (${taskModels.join(' -> ')})`)
  assert.ok(taskModels.includes('m-vision'), `task automatically upgraded to m-vision upon read_image (${taskModels.join(' -> ')})`)
  assert.equal(visionSawImage, true, 'm-vision received the actual image payload on the upgraded step')
  assert.deepEqual(events.filter((event: { type: string }) => event.type === 'error'), [])
})

test('main conversation upgrades from a text-only model on initial pasted image and forwards pasted images to an idle vision model in background tasks', { timeout: DSH_TIMEOUT_MS }, async (t) => {
  const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const callsLog: Array<{ model: string, hasImage: boolean, isMain: boolean, text: string }> = []

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      if (req.method !== 'POST' || !(req.url ?? '').endsWith('/chat/completions')) {
        res.writeHead(404).end('{}')
        return
      }
      const body = JSON.parse(raw) as {
        model: string
        messages?: Array<{ role: string, content?: unknown, tool_calls?: Array<{ function?: { name?: string, arguments?: string } }> }>
        tools?: Array<{ function?: { name?: string } }>
      }
      const messages = body.messages ?? []
      const serialized = JSON.stringify(messages)
      const isMain = (body.tools ?? []).some(tool => tool.function?.name === 'commit_route')
      const hasImage = serialized.includes('image_url')
      callsLog.push({ model: body.model, hasImage, isMain, text: serialized })

      const writeSse = (delta: object, finish: string) => {
        const frame = (choices: unknown[], extra: object = {}) =>
          res.write(`data: ${JSON.stringify({ id: 'cmpl-img', object: 'chat.completion.chunk', created: 1, model: body.model, choices, ...extra })}\n\n`)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        frame([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])
        frame([{ index: 0, delta, finish_reason: null }])
        frame([{ index: 0, delta: {}, finish_reason: finish }])
        frame([], { usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })
        res.end('data: [DONE]\n\n')
      }

      if (isMain) {
        const routedIds = messages
          .flatMap(m => m.tool_calls ?? [])
          .filter(c => c.function?.name === 'commit_route')
          .map(c => JSON.parse(c.function?.arguments || '{}').requestId)
        const textParts = (content: unknown) =>
          Array.isArray(content) ? content.map((p: { text?: string }) => p.text ?? '').join('') : String(content ?? '')
        const unrouted = messages
          .filter(m => m.role === 'user')
          .flatMap(m => requestsIn(textParts(m.content)))
          .find(r => !routedIds.includes(r.id))
        if (unrouted) {
          const plan = {
            requestId: unrouted.id,
            notice: '已交给后台按截图修改样式',
            goals: [{ goal: '按截图修改样式', disposition: 'delegate' }],
            actions: [{ kind: 'start', title: '按截图修改样式', brief: 'BACKGROUND_PASTED_IMAGE_TASK' }],
          }
          return writeSse({
            tool_calls: [{
              index: 0,
              id: 'call_delegate_img',
              type: 'function',
              function: { name: 'commit_route', arguments: JSON.stringify(plan) },
            }],
          }, 'tool_calls')
        }
      }

      writeSse({ content: `done-by-${body.model}` }, 'stop')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  t.after(() => { server.closeAllConnections(); server.close() })

  const provider: Provider = {
    id: 'custom-mixed',
    name: 'Mixed Pool',
    api: 'openai-completions',
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    key: GATEWAY_KEY,
    models: [
      { id: 'm-text-main' },
      { id: 'm-text-worker' },
      { id: 'm-vision-main', image: true },
      { id: 'm-vision-worker', image: true },
    ],
  }

  let currentDefault = { provider: provider.id, model: 'm-text-main' }
  let activeBridge: ReturnType<typeof bridge> | null = null
  const backgroundPrompts: string[] = []

  const { events, bridge, relaunch } = await startHarness(t, {
    models: () => ({
      providers: piAiProviders([provider]),
      deepseek: false,
      defaultModel: currentDefault,
    }),
    env: { DEEPSEEK_API_KEY: '', ...providerEnv([provider]) },
    tasks: {
      start: async (task, place) => {
        assert.equal(place.images?.length, 1, 'request-runtime forwarded the pasted image to tasks.start')
        const agent = activeBridge!
        const started = await agent.startTask()
        assert.equal(started.ok, true)
        if (!started.ok) throw new Error('startTask failed')
        backgroundPrompts.push(started.taskId)
        void agent.promptTask(started.taskId, task.brief, { origin: 'router' }, [{ data: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }])
        return { taskId: started.taskId }
      },
      message: async () => ({}),
      stop: async () => ({}),
    },
  })

  // 1. Start on text-only m-text-main: connection initially cannot admit inline images, and runtimePool picks a vision model.
  const first = bridge()
  const initialInfo = await first.start()
  assert.equal(first.canSeeImages(), false)
  const pickedVision = await first.pickImageModel(provider.id)
  assert.deepEqual(pickedVision, { provider: provider.id, model: 'm-vision-main' })

  // 2. Controlled reconnect keeping the conversation session, syncing the resumed session onto m-vision-main.
  currentDefault = pickedVision!
  relaunch()
  await first.dispose()
  const second = bridge()
  activeBridge = second
  await second.start({ resumeSessionId: initialInfo.sessionId })
  assert.equal(second.canSeeImages(), true)
  await second.setConfig('model', modelValue(pickedVision!))

  // 3. First prompt of the conversation sends a pasted PNG and delegates to a background task.
  await second.prompt('请照着这张截图在后台修改样式', [{ id: `${'a'.repeat(64)}.png`, data: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }])
  assert.equal(backgroundPrompts.length, 1)
  await eventually(() => events.some((e: { type?: string, taskId?: string }) => e.type === 'task_end' && e.taskId === backgroundPrompts[0]))

  const mainCalls = callsLog.filter(c => c.isMain)
  const bgCalls = callsLog.filter(c => !c.isMain && c.text.includes('BACKGROUND_PASTED_IMAGE_TASK'))
  assert.ok(mainCalls.length >= 1 && mainCalls.every(c => c.model === 'm-vision-main' && c.hasImage), `main conversation used m-vision-main with inline image: ${JSON.stringify(mainCalls.map(c => [c.model, c.hasImage]))}`)
  assert.ok(bgCalls.length >= 1, 'background task ran with delegated brief')
  assert.equal(bgCalls[0]!.model, 'm-vision-worker', `background task skipped m-text-worker and avoided foreground m-vision-main, landing on m-vision-worker (${bgCalls.map(c => c.model).join(', ')})`)
  assert.equal(bgCalls[0]!.hasImage, true, 'background task received the pasted PNG inline')
  assert.deepEqual(events.filter((event: { type: string }) => event.type === 'error'), [])
})
