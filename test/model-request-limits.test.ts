import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { AttachmentId, AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction-basic'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  LlmRuntime,
  createAssistantMessage,
  createMessage,
  createUserMessage,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmFailure,
  type MessageId,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import attachmentLocalPlugin from '@deepseek-ai/dsh-attachment-local'
import * as llmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import {
  installRequestBodyGuard,
  measureOutboundRequestBytes,
} from '../plugins/host/lib/request-body-guard.ts'
import { createImageStore } from '../src/backend/image-store.ts'
import { scratch } from './fixtures/scratch.js'
import {
  modelValue,
  piAiProviders,
  providerCompactionPolicies,
  providerEnv,
  providerRequestLimits,
  type Provider,
} from '../src/backend/model-providers.ts'
import {
  VIVA_REQUEST_BODY_TOO_LARGE_CODE,
} from '../src/shared/provider-request-limits.ts'
import { requestsIn } from '../src/shared/request-routing/header.ts'
import { DSH_TIMEOUT_MS, replies, startHarness } from './fixtures/dsh-harness.ts'

const GATEWAY_KEY = 'sk-intranet-0000000000wxyz'

/** Deterministic CRC32 table for pure-Node valid PNG generation. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

/** Generate a valid deterministic high-entropy RGB PNG whose JPEG/PNG re-encodes stay ~150–380 KB. */
function noisyPng(width: number, height: number, seed: number): Buffer {
  const rowBytes = 1 + width * 3
  const raw = Buffer.alloc(rowBytes * height)
  let state = (seed ^ 0x9e3779b9) >>> 0
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes
    raw[rowStart] = 0 // filter: None
    for (let x = 0; x < width * 3; x += 1) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      raw[rowStart + 1 + x] = state & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // truecolor RGB
  const idat = zlib.deflateSync(raw, { level: 0 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

interface CapturedWireCall {
  readonly path: string
  readonly rawBytes: number
  readonly body: Record<string, unknown>
}

const COMPACTED_SUMMARY_REPLY = [
  '## Primary Request and Intent',
  '- Keep compacted context.',
  '## Key Technical Concepts',
  '- (none)',
  '## Files and Code',
  '- (none)',
  '## Errors and Fixes',
  '- (none)',
  '## Pending Jobs',
  '- (none)',
  '## Current Work',
  '- (none)',
  '## Next Step',
  '- (none)',
  '## Critical Context',
  '- (none)',
].join('\n')

function writeOpenAiCompletionsSse(
  res: http.ServerResponse,
  model: string,
  delta: Record<string, unknown>,
  finishReason: 'stop' | 'tool_calls',
) {
  const send = (choices: unknown[], extra: Record<string, unknown> = {}) => {
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model, choices, ...extra })}\n\n`)
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  send([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])
  send([{ index: 0, delta, finish_reason: null }])
  send([{ index: 0, delta: {}, finish_reason: finishReason }])
  send([], { usage: { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 } })
  res.end('data: [DONE]\n\n')
}

function writeOpenAiResponsesSse(res: http.ServerResponse, model: string, text: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (event: Record<string, unknown>) => {
    res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
  }
  const baseResp = { id: 'resp_1', object: 'response', created_at: 1, model, output: [] }
  emit({ type: 'response.created', response: { ...baseResp, status: 'in_progress' } })
  const item = { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] }
  emit({ type: 'response.output_item.added', output_index: 0, item })
  emit({ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
  emit({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text })
  emit({ type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text })
  const doneItem = { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
  emit({ type: 'response.output_item.done', output_index: 0, item: doneItem })
  emit({
    type: 'response.completed',
    response: {
      ...baseResp,
      status: 'completed',
      output: [doneItem],
      usage: { input_tokens: 32, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 44 },
    },
  })
  res.end()
}

function writeAnthropicSse(res: http.ServerResponse, model: string, text: string) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (type: string, payload: Record<string, unknown>) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
  }
  emit('message_start', {
    message: {
      id: 'msg_anth_1',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 32, output_tokens: 1 },
    },
  })
  emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  emit('content_block_stop', { index: 0 })
  emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } })
  emit('message_stop', {})
  res.end()
}

async function startMultiProtocolServer(options: {
  hardMaxBodyBytes?: () => number | undefined
  customCompletionsDecision?: (body: Record<string, unknown>, rawBytes: number) => { toolCalls?: unknown[], content?: string } | null
} = {}) {
  const captured: CapturedWireCall[] = []
  let rejected413Count = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks)
      const rawBytes = rawBuf.length
      const hardCap = options.hardMaxBodyBytes?.()
      if (hardCap !== undefined && rawBytes > hardCap) {
        rejected413Count += 1
        res.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({
          error: { message: `413 Request Entity Too Large (${rawBytes} > ${hardCap})` },
        }))
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const body = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>
      captured.push({ path: pathname, rawBytes, body })
      const model = String(body.model ?? 'gw-model')

      if (pathname.endsWith('/chat/completions')) {
        const serialized = JSON.stringify(body.messages ?? [])
        if (serialized.includes('## Primary Request and Intent')) {
          writeOpenAiCompletionsSse(res, model, { content: COMPACTED_SUMMARY_REPLY }, 'stop')
          return
        }
        const custom = options.customCompletionsDecision?.(body, rawBytes) ?? null
        if (custom?.toolCalls) {
          writeOpenAiCompletionsSse(res, model, { tool_calls: custom.toolCalls }, 'tool_calls')
          return
        }
        if (custom?.content !== undefined) {
          writeOpenAiCompletionsSse(res, model, { content: custom.content }, 'stop')
          return
        }

        const tools = (body.tools as Array<{ function?: { name?: string } }> | undefined) ?? []
        if (tools.some(t => t.function?.name === 'commit_route')) {
          const msgs = (body.messages as Array<{ role?: string, content?: unknown, tool_calls?: Array<{ function?: { name?: string, arguments?: string } }> }> | undefined) ?? []
          const routedIds = msgs
            .flatMap(m => m.tool_calls ?? [])
            .filter(tc => tc.function?.name === 'commit_route')
            .map(tc => {
              try { return (JSON.parse(tc.function?.arguments ?? '{}') as { requestId?: string }).requestId } catch { return undefined }
            })
          const textOf = (content: unknown) => Array.isArray(content)
            ? content.map((part: { text?: string }) => part.text ?? '').join('')
            : String(content ?? '')
          const unrouted = msgs
            .filter(m => m.role === 'user')
            .flatMap(m => requestsIn(textOf(m.content)))
            .find(r => !routedIds.includes(r.id))
          if (unrouted) {
            const routeArgs = {
              requestId: unrouted.id,
              goals: [{ goal: unrouted.words.trim().slice(0, 40) || '处理图片请求', disposition: 'answer' }],
              actions: [{ kind: 'reply', scope: '直接回复' }],
            }
            writeOpenAiCompletionsSse(res, model, {
              tool_calls: [{ index: 0, id: `call_${unrouted.id.slice(0, 8)}`, type: 'function', function: { name: 'commit_route', arguments: JSON.stringify(routeArgs) } }],
            }, 'tool_calls')
            return
          }
        }
        writeOpenAiCompletionsSse(res, model, { content: '内网网关正常回复' }, 'stop')
        return
      }

      if (pathname.endsWith('/responses')) {
        writeOpenAiResponsesSse(res, model, 'Responses 正常回复')
        return
      }

      if (pathname.endsWith('/messages')) {
        writeAnthropicSse(res, model, 'Anthropic 正常回复')
        return
      }

      res.writeHead(404).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    baseUrlV1: `http://127.0.0.1:${address.port}/v1`,
    baseUrlRoot: `http://127.0.0.1:${address.port}`,
    captured,
    rejected413Count: () => rejected413Count,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

test('three wire protocols (openai-completions, openai-responses, anthropic-messages): conservative critical-byte measurement and zero-send pre-flight gate on first turn without header', async (t) => {
  const gateway = await startMultiProtocolServer()
  t.after(() => gateway.close())

  const protocols = [
    { id: 'custom-comp', api: 'openai-completions', baseURL: gateway.baseUrlV1 },
    { id: 'custom-resp', api: 'openai-responses', baseURL: gateway.baseUrlV1 },
    { id: 'custom-anth', api: 'anthropic-messages', baseURL: gateway.baseUrlRoot },
  ] as const

  for (const proto of protocols) {
    const rawProviders = {
      [proto.id]: {
        displayName: proto.id,
        api: proto.api,
        baseURL: proto.baseURL,
        apiKeyEnv: 'TEST_GATEWAY_KEY',
        defaultContextWindow: 262_144,
        defaultMaxTokens: 8_192,
        models: [{ id: 'm1', name: 'm1', contextWindow: 262_144, maxTokens: 8_192, input: ['text', 'image'] as const }],
      },
    }

    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    const credentials = { resolve: async () => ({ value: GATEWAY_KEY }) }
    ctx.provide('credentials')
    ctx.provide('agents')
    ctx.provide('sessions')
    Object.assign(ctx, {
      credentials,
      agents: {},
      sessions: { get: () => undefined },
    })
    ctx.plugin(llmPiAi, { providers: rawProviders as never })
    await new Promise(resolve => setImmediate(resolve))

    // Construct a realistic multi-message request with Chinese prose, JSON-escaped quotes/newlines in tool-call arguments,
    // a file handle block, and no prior session requestHeader:
    const fileRef: FileAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${'a'.repeat(64)}`),
      name: '网关日志.txt',
      bytes: 8192,
    }
    const callId = brandString<ToolCallId>('call_escaped_1')
    const heavyArgs = JSON.stringify({
      note: '中文与转义字符 "quote" \\backslash \n newline '.repeat(300),
      nested: { items: Array.from({ length: 40 }, (_, i) => `条目-${i}-"值"`) },
    })
    const request: GenerateOptions = {
      provider: proto.id,
      model: 'm1',
      system: '你是内网工程助手，请保持简洁准确。'.repeat(20),
      tools: [{
        name: 'inspect_log',
        description: '读取日志片段',
        parameters: { type: 'object', properties: { note: { type: 'string' } } },
      }],
      messages: [
        createUserMessage({
          content: [
            { type: 'text', text: '请先查看这份日志附件：'.repeat(80) },
            { type: 'file', attachment: fileRef },
          ],
          source: { kind: 'user' },
        }),
        createAssistantMessage({
          content: [
            { type: 'reasoning', text: '先调用工具检查日志内容。'.repeat(30) },
            { type: 'tool-call', id: callId, name: 'inspect_log', arguments: heavyArgs },
          ],
          source: { provider: proto.id, model: 'm1' },
        }),
        createMessage({
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: '日志结果：一切正常\n'.repeat(120) }],
          source: { kind: 'tool', callId },
        }),
        createUserMessage({
          content: [{ type: 'text', text: '总结上面的结论' }],
          source: { kind: 'user' },
        }),
      ],
      maxTokens: 1024,
    }

    const modelInfo = await llm.resolveModelInfo(proto.id, 'm1')
    const specAllow = { maxBytes: 1_000_000, maxRequestMb: 1, api: proto.api }
    const measured = await measureOutboundRequestBytes(ctx, request, specAllow, modelInfo)
    assert.ok(measured, `${proto.api}: measured request bytes`)

    // 1. Just above measured totalBytes -> passes gate and sends 1 wire request; verify conservative & tight bound!
    let dynamicLimit = measured.totalBytes + 32
    installRequestBodyGuard(ctx, {
      providerLimits: {
        get [proto.id]() {
          return { maxBytes: dynamicLimit, maxRequestMb: 1, api: proto.api }
        },
      },
    })

    const beforeCount = gateway.captured.length
    const chunks1 = []
    for await (const chunk of llm.stream(request)) chunks1.push(chunk)
    assert.equal(gateway.captured.length, beforeCount + 1, `${proto.api}: allowed request sent once`)
    const wire = gateway.captured.at(-1)!
    assert.ok(
      measured.totalBytes >= wire.rawBytes,
      `${proto.api}: measured (${measured.totalBytes}) must never underestimate actual wire bytes (${wire.rawBytes})`,
    )
    assert.ok(
      measured.totalBytes - wire.rawBytes < 3_500,
      `${proto.api}: measured (${measured.totalBytes}) stays tight against actual wire bytes (${wire.rawBytes})`,
    )

    // 2. Lower limit below actual wire bytes -> blocked BEFORE network I/O (zero additional HTTP requests)!
    dynamicLimit = wire.rawBytes - 64
    const chunks2 = []
    for await (const chunk of llm.stream(request)) chunks2.push(chunk)
    assert.equal(gateway.captured.length, beforeCount + 1, `${proto.api}: oversized request made ZERO HTTP calls`)
    const finish = chunks2.at(-1)
    assert.ok(finish && finish.type === 'finish' && finish.reason.kind === 'error')
    assert.equal(finish.reason.failure.code, VIVA_REQUEST_BODY_TOO_LARGE_CODE)
  }
})

test('text-only custom models project historical images to text placeholders without counting inline Base64 bytes', async () => {
  const imageRef: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${'b'.repeat(64)}`),
    mediaType: 'image/png',
    bytes: 900_000,
    width: 1600,
    height: 1200,
    name: 'diagram.png',
  }
  let readImageCalled = false
  const fakeAttachments: Partial<AttachmentStore> = {
    readImageRequest: async () => {
      readImageCalled = true
      throw new Error('text-only model must not read inline image variants')
    },
  }
  const ctx = new Context()
  new LlmRuntime(ctx)
  ctx.provide('attachments')
  Object.assign(ctx, { attachments: fakeAttachments })

  const request: GenerateOptions = {
    provider: 'custom-text',
    model: 'coder-only',
    messages: [
      createUserMessage({
        content: [
          { type: 'text', text: '看下之前贴过的架构说明' },
          { type: 'image', attachment: imageRef },
        ],
        source: { kind: 'user' },
      }),
    ],
  }
  const measured = await measureOutboundRequestBytes(
    ctx,
    request,
    { maxBytes: 100_000, maxRequestMb: 0.1, api: 'openai-completions' },
    { provider: 'custom-text', id: 'coder-only', name: 'coder-only', inputModalities: ['text'] },
  )
  assert.ok(measured)
  assert.equal(readImageCalled, false, 'does not decode or price inline image variants for text-only model')
  assert.equal(measured.retainedImageSavings.length, 0)
  assert.ok(measured.totalBytes < 2_000, `expected tiny placeholder size, got ${measured.totalBytes}`)
})

test('cross-model reasoning is excluded from wire byte measurement and passing vision turns skip duplicate readImageRequest I/O', async (t) => {
  const gateway = await startMultiProtocolServer()
  t.after(() => gateway.close())

  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  let readImageCalls = 0
  const imageRef: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${'d'.repeat(64)}`),
    mediaType: 'image/png',
    bytes: 180_000,
    width: 800,
    height: 600,
  }
  ctx.provide('credentials')
  ctx.provide('agents')
  ctx.provide('sessions')
  ctx.provide('attachments')
  Object.assign(ctx, {
    credentials: { resolve: async () => ({ value: GATEWAY_KEY }) },
    agents: {},
    sessions: { get: () => undefined },
    attachments: {
      readImageRequest: async () => {
        readImageCalls += 1
        return {
          mediaType: 'image/jpeg',
          bytes: 120_000,
          width: 800,
          height: 600,
          data: new Uint8Array(120_000),
        }
      },
      imageHostPath: () => undefined,
    },
  })
  ctx.plugin(llmPiAi, {
    providers: {
      'custom-cross': {
        displayName: 'Cross',
        api: 'openai-completions',
        baseURL: gateway.baseUrlV1,
        apiKeyEnv: 'MOCK',
        defaultContextWindow: 1_000_000,
        defaultMaxTokens: 16_384,
        models: [{ id: 'm1', name: 'm1', contextWindow: 1_000_000, maxTokens: 16_384, input: ['text', 'image'] }],
      },
    } as never,
  })
  await new Promise(resolve => setImmediate(resolve))

  const spec = { api: 'openai-completions', maxBytes: 4_000_000, maxRequestMb: 4 }
  installRequestBodyGuard(ctx, { providerLimits: { 'custom-cross': spec } })

  // 120 turns of historical `deepseek-official` reasoning (> 4 MB of raw reasoning text, ~10 KB on wire):
  const messages: GenerateOptions['messages'] = [
    createUserMessage({ content: [{ type: 'text', text: '之前的问题' }], source: { kind: 'user' } }),
  ]
  for (let i = 0; i < 120; i += 1) {
    messages.push(
      createAssistantMessage({
        source: { provider: 'deepseek-official', model: 'deepseek-flash' },
        content: [
          { type: 'reasoning', text: '继续推理'.repeat(2800) },
          { type: 'text', text: '这是答复' },
        ],
      }),
      createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }),
    )
  }

  const opts: GenerateOptions = { provider: 'custom-cross', model: 'm1', messages }
  const info = await llm.resolveModelInfo('custom-cross', 'm1')
  const measured = await measureOutboundRequestBytes(ctx, opts, spec, info)
  assert.ok(measured)
  assert.ok(measured.totalBytes < 35_000, `foreign reasoning must not inflate byte count (got ${measured.totalBytes})`)

  const chunks = []
  for await (const chunk of llm.stream(opts)) chunks.push(chunk)
  assert.equal(gateway.captured.length, 1, '10 KB wire request with 4 MB foreign reasoning passes gate and sends cleanly')
  assert.ok(measured.totalBytes >= gateway.captured[0]!.rawBytes)

  // Passing 1-image vision turn well under 4 MB skips `readImageRequest()` in the guard (zero duplicate I/O):
  const visionReq: GenerateOptions = {
    provider: 'custom-cross',
    model: 'm1',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: '看一张小图' }, { type: 'image', attachment: imageRef }],
        source: { kind: 'user' },
      }),
    ],
  }
  const visionMeasured = await measureOutboundRequestBytes(ctx, visionReq, spec, info)
  assert.ok(visionMeasured && visionMeasured.totalBytes <= spec.maxBytes)
  assert.equal(readImageCalls, 0, 'zero-I/O upper-bound fast path avoids reading attachment variants twice')
})

test('compaction summarization (purpose === "compaction") shares the same outbound byte gate: offloads images first and blocks oversized pure-text summaries with zero sends', async () => {
  const sessionId = brandString<SessionId>('session-compact-gate')
  const imgSeq = SessionSeq(1)
  const imageRef: ImageAttachmentRef = {
    attachmentId: brandString<AttachmentId>(`sha256:${'c'.repeat(64)}`),
    mediaType: 'image/jpeg',
    bytes: 350_000,
    width: 1024,
    height: 1024,
  }
  let contentGen = 0
  let offloaded = false
  const fakeSession = {
    id: sessionId,
    surface: {
      nodes: [imgSeq],
      get contentGeneration() { return contentGen },
      replaceGeneration: 0,
    },
    eventAt: (seq: SessionSeq) => (seq === imgSeq ? { seq: imgSeq, type: 'user/message' } : undefined),
    deriveEventMessage: () => ({
      id: brandString<MessageId>('msg_compact_img'),
      role: 'user',
      content: [{ type: 'image', attachment: imageRef, ...(offloaded ? { offloaded: true } : {}) }],
    }),
  }

  let downstreamCalls = 0
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  ctx.provide('agents')
  ctx.provide('sessions')
  ctx.provide('attachments')
  Object.assign(ctx, {
    agents: {},
    sessions: { get: (id: SessionId) => (id === sessionId ? fakeSession : undefined) },
    attachments: {
      readImageRequest: async () => ({
        mediaType: 'image/jpeg',
        bytes: 300_000,
        width: 1024,
        height: 1024,
        data: new Uint8Array(300_000),
      }),
      imageHostPath: () => undefined,
    },
  })

  llm.registerAdapter(['custom-compact'], new class extends LlmAdapter {
    override async resolveModel() {
      return { provider: 'custom-compact', id: 'm-compact', name: 'm-compact', inputModalities: ['text', 'image'] as const }
    }
    override imageRequestTarget() {
      return { width: 1024, height: 1024, maxBytes: 380_000 }
    }
    override async *stream() {
      downstreamCalls += 1
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }())

  installRequestBodyGuard(ctx, {
    providerLimits: {
      'custom-compact': { maxBytes: 200_000, maxRequestMb: 0.2, api: 'openai-completions' },
    },
  })

  // 1. Retained image pushes compaction summary over 200 KB -> yields IMAGE_OFFLOAD_REQUIRED (zero network sends):
  const reqWithImage: GenerateOptions = {
    provider: 'custom-compact',
    model: 'm-compact',
    sessionId,
    purpose: 'compaction',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: 'summarize' }, { type: 'image', attachment: imageRef }],
        source: { kind: 'user' },
      }),
    ],
  }
  const chunks1 = []
  for await (const c of llm.stream(reqWithImage)) chunks1.push(c)
  assert.equal(downstreamCalls, 0)
  const f1 = chunks1.at(-1)
  assert.ok(f1 && f1.type === 'finish' && f1.reason.kind === 'error')
  assert.equal(f1.reason.failure.code, IMAGE_OFFLOAD_REQUIRED_CODE)
  assert.equal(f1.reason.failure.offloadImages, 1)

  // 2. After offloading image (contentGen advances) and retrying compaction summary, it fits <= 200 KB and succeeds:
  offloaded = true
  contentGen += 1
  const reqOffloaded: GenerateOptions = {
    ...reqWithImage,
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: 'summarize' }, { type: 'image', attachment: imageRef, offloaded: true }],
        source: { kind: 'user' },
      }),
    ],
  }
  const chunks2 = []
  for await (const c of llm.stream(reqOffloaded)) chunks2.push(c)
  assert.equal(downstreamCalls, 1)

  // 3. Pure-text compaction summary exceeding 200 KB fails fast with VIVA_REQUEST_BODY_TOO_LARGE (zero network sends):
  const reqHugeText: GenerateOptions = {
    provider: 'custom-compact',
    model: 'm-compact',
    sessionId,
    purpose: 'compaction',
    messages: [
      createUserMessage({
        content: [{ type: 'text', text: '超长历史文本'.repeat(20_000) }],
        source: { kind: 'user' },
      }),
    ],
  }
  const chunks3 = []
  for await (const c of llm.stream(reqHugeText)) chunks3.push(c)
  assert.equal(downstreamCalls, 1, 'oversized pure-text compaction summary never hits network')
  const f3 = chunks3.at(-1)
  assert.ok(f3 && f3.type === 'finish' && f3.reason.kind === 'error')
  assert.equal(f3.reason.failure.code, VIVA_REQUEST_BODY_TOO_LARGE_CODE)
})

test('agent/request-error guard prevents infinite loops under retryPolicy.mode === "always" across both listener orders and bounds HTTP 413 recovery', async () => {
  for (const order of ['llm-retry-first', 'host-first'] as const) {
    const ctx = new Context()
    ctx.provide('agents')
    ctx.provide('sessions')
    ctx.provide('sessionProjections')
    ctx.provide('compaction')

    const retryEvents: unknown[] = []
    const states = new WeakMap<object, unknown>()
    const listeners: Array<{ key: string, init: () => unknown, apply: (state: unknown, event: { type: string, data: unknown }) => unknown }> = []

    let shouldCompactAdvance = false
    let surfaceImageCount = 0

    const makeAgent = () => {
      let contentGen = 0
      let replaceGen = 0
      const imageSeq = SessionSeq(1)
      const session = {
        surface: {
          get nodes() { return surfaceImageCount > 0 ? [imageSeq] : [] },
          get contentGeneration() { return contentGen },
          get replaceGeneration() { return replaceGen },
        },
        eventAt(seq: SessionSeq) {
          if (seq !== imageSeq || surfaceImageCount <= 0) return undefined
          return { seq: imageSeq, type: 'user/message' }
        },
        deriveEventMessage() {
          return {
            id: brandString<MessageId>('msg_img'),
            role: 'user',
            content: Array.from({ length: surfaceImageCount }, (_, idx) => ({
              type: 'image' as const,
              attachment: {
                attachmentId: brandString<AttachmentId>(`sha256:${String(idx).padStart(64, '0')}`),
                mediaType: 'image/png' as const,
                bytes: 200_000,
                width: 800,
                height: 600,
              },
            })),
          }
        },
        advanceContent(removed: number) {
          surfaceImageCount = Math.max(0, surfaceImageCount - removed)
          contentGen += 1
        },
        advanceReplace() {
          replaceGen += 1
        },
        append(type: string, data: unknown) {
          if (type === 'llm/retry') retryEvents.push(data)
          for (const def of listeners) {
            const prev = states.has(session) ? states.get(session) : def.init()
            states.set(session, def.apply(prev, { type, data }))
          }
          return { seq: 1 }
        },
      }
      return { session } as unknown as Agent & { session: typeof session }
    }

    Object.assign(ctx, {
      agents: {},
      sessions: { get: () => undefined },
      compaction: {
        compactIfNeeded: async (agent: ReturnType<typeof makeAgent>) => {
          if (shouldCompactAdvance) agent.session.advanceReplace()
          return null
        },
      },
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

    // Wire compaction/summary-error listener matching dsh-compaction-image-offload's seam:
    ctx.on('compaction/summary-error', ({ session, error }) => {
      if (error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE && error.failure.offloadImages) {
        const typed = session as unknown as ReturnType<typeof makeAgent>['session']
        if (surfaceImageCount > 0) {
          typed.advanceContent(error.failure.offloadImages)
          return true
        }
      }
      return false
    })

    const mountGuard = () => ctx.plugin(inner => {
      installRequestBodyGuard(inner, {
        providerLimits: {
          'custom-gw': { maxBytes: 4_000_000, maxRequestMb: 4, api: 'openai-responses' },
        },
      })
    })

    if (order === 'llm-retry-first') {
      ctx.plugin(llmRetry)
      mountGuard()
    } else {
      mountGuard()
      ctx.plugin(llmRetry)
    }
    await new Promise(resolve => setImmediate(resolve))

    const alwaysPolicy = resolveRetryPolicy({
      mode: 'always',
      backoff: { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 },
    }, 'test.always')

    const dispatch = (
      agent: Agent,
      provider: string,
      turn: number,
      step: number,
      failure: LlmFailure,
    ) => ctx.waterfall(
      'agent/request-error',
      { agent, turn, step, provider, failure, retryPolicy: alwaysPolicy, signal: new AbortController().signal },
      () => Promise.resolve<RequestErrorAction>(undefined),
    )

    // 1. Uncompactable VIVA_REQUEST_BODY_TOO_LARGE under `always` mode terminates immediately with ZERO llm/retry events:
    const agent1 = makeAgent()
    shouldCompactAdvance = false
    const unrecoverable: LlmFailure = {
      code: VIVA_REQUEST_BODY_TOO_LARGE_CODE,
      message: '[VIVA_REQUEST_BODY_TOO_LARGE limitMb=4] oversized',
    }
    assert.equal(await dispatch(agent1, 'custom-gw', 1, 1, unrecoverable), undefined, `${order}: stops immediately without compaction progress`)
    assert.equal(retryEvents.length, 0, `${order}: always mode never sees deterministic body limit failure`)

    // 2. Compactable VIVA_REQUEST_BODY_TOO_LARGE retries ONCE when replaceGeneration advances, then stops if still oversized:
    const agent2 = makeAgent()
    shouldCompactAdvance = true
    assert.deepEqual(await dispatch(agent2, 'custom-gw', 1, 1, unrecoverable), { kind: 'retry' }, `${order}: retries once after surface compaction`)
    assert.equal(await dispatch(agent2, 'custom-gw', 1, 1, unrecoverable), undefined, `${order}: stops on second overflow in same step`)
    assert.equal(retryEvents.length, 0)

    // 3. Downstream CONTEXT_WINDOW_EXCEEDED / IMAGE_OFFLOAD_REQUIRED without surface progress does NOT spin under `always`:
    const agent3 = makeAgent()
    assert.equal(
      await dispatch(agent3, 'custom-gw', 1, 1, { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'context overflow' }),
      undefined,
      `${order}: suppresses zero-progress always retry on deterministic overflow`,
    )

    // 4. Real upstream HTTP 413 (`pi-ai` parenthesized bodyless format classified as CONTEXT_WINDOW_EXCEEDED!)
    //    offloads 2 batches of images AND STILL gets 1 text compaction chance on the 3rd 413 before stopping:
    const agent4 = makeAgent()
    shouldCompactAdvance = true
    surfaceImageCount = 4
    const http413: LlmFailure = {
      code: CONTEXT_WINDOW_EXCEEDED_CODE,
      message: 'custom-gw API error (413): 413 status code (no body)',
    }
    assert.deepEqual(await dispatch(agent4, 'custom-gw', 2, 1, http413), { kind: 'retry' }, `${order}: HTTP 413 #1 offloads half (2 images)`)
    assert.equal(surfaceImageCount, 2)
    assert.deepEqual(await dispatch(agent4, 'custom-gw', 2, 1, http413), { kind: 'retry' }, `${order}: HTTP 413 #2 offloads remaining 2 images`)
    assert.equal(surfaceImageCount, 0)
    assert.deepEqual(await dispatch(agent4, 'custom-gw', 2, 1, http413), { kind: 'retry' }, `${order}: HTTP 413 #3 compacts text history once`)
    assert.equal(agent4.session.surface.replaceGeneration, 1)
    assert.equal(await dispatch(agent4, 'custom-gw', 2, 1, http413), undefined, `${order}: HTTP 413 #4 stops cleanly after both image offload and compaction exhausted`)

    // 5. Non-413 errors (both `400 ...` and `custom-gw API error (400): ... 413`) are NOT treated as HTTP 413:
    retryEvents.length = 0
    const agent5 = makeAgent()
    const badParam400: LlmFailure = { code: 'INVALID_REQUEST', message: '400 Bad Request: parameter count=413 is invalid' }
    assert.deepEqual(await dispatch(agent5, 'custom-gw', 3, 1, badParam400), { kind: 'retry' }, `${order}: non-413 400 delegates to always policy`)
    const paren400: LlmFailure = { code: 'INVALID_REQUEST', message: 'custom-gw API error (400): field limit=413 payload too large' }
    assert.deepEqual(await dispatch(agent5, 'custom-gw', 3, 2, paren400), { kind: 'retry' }, `${order}: parenthesized (400) delegates to always policy`)
    assert.equal(retryEvents.length, 2)
  }
})

test('real DSH end-to-end: 10 noisy images stay <= 1 MB via offload, DeepSeek official and pasted/ task forwarding keep full fidelity, and lowering maxRequestMb governs resumed topics and compaction summaries', { timeout: DSH_TIMEOUT_MS * 2 }, async (t) => {
  let currentMaxRequestMb = 1
  const gateway = await startMultiProtocolServer()
  t.after(() => gateway.close())

  const buildProvider = (maxRequestMb: number): Provider => ({
    id: 'custom-gw',
    name: '内网网关',
    api: 'openai-completions',
    baseURL: gateway.baseUrlV1,
    key: GATEWAY_KEY,
    maxRequestMb,
    models: [
      { id: 'gw-vision-1m', contextWindow: 1_000_000, maxTokens: 16_384, image: true },
    ],
  })

  const { dir, llm, events, bridge, relaunch } = await startHarness(t, {
    imagesDir: root => path.join(root, 'images'),
    models: () => {
      const providers = [buildProvider(currentMaxRequestMb)]
      return {
        providers: piAiProviders(providers),
        requestLimits: providerRequestLimits(providers),
        compactionPolicies: providerCompactionPolicies(providers),
        deepseek: true,
        defaultModel: { provider: 'custom-gw', model: 'gw-vision-1m' },
      }
    },
    env: providerEnv([buildProvider(1)]),
  })

  const imageStore = createImageStore({ dir: () => path.join(dir, 'images') })
  const tenImages = Array.from({ length: 10 }, (_, index) => {
    const buf = noisyPng(560, 440, index + 1)
    return { buf, base64: buf.toString('base64'), mimeType: 'image/png' as const }
  })
  // Save the first high-resolution image in Viva's `pasted/` store to verify lossless task forwarding:
  const hiResBuf = noisyPng(1400, 1000, 99)
  const hiResHash = createHash('sha256').update(hiResBuf).digest('hex')
  const kept = imageStore.keep(hiResBuf)
  assert.ok(kept.id.includes(hiResHash.slice(0, 16)))

  const agent = bridge()
  await agent.start()
  const topicSessionId = agent.currentSession()
  assert.ok(topicSessionId)

  // 1. Send 10 complex noisy images in a single prompt under `maxRequestMb = 1` (1,000,000 bytes):
  //    Raw PNGs total > 26 MB; compressed variants total > 2.2 MB Base64.
  //    `viva-host` offloads leading occurrences so every outbound HTTP call is strictly <= 1,000,000 bytes!
  await agent.prompt(
    '请查看这 10 张截图并简要回复',
    tenImages.map(({ base64, mimeType }) => ({ data: base64, mimeType })),
  )
  assert.deepEqual(events.filter(e => e.type === 'error'), [])
  assert.ok(gateway.captured.length >= 2, 'custom gateway handled routing + reply')
  assert.equal(gateway.rejected413Count(), 0)
  for (const call of gateway.captured) {
    assert.ok(
      call.rawBytes <= 1_000_000,
      `every custom-gw HTTP body must stay <= 1,000,000 bytes, got ${call.rawBytes}`,
    )
  }
  const latestCustomBody = JSON.stringify(gateway.captured.at(-1)!.body)
  assert.match(latestCustomBody, /image omitted to fit request image limits/, 'oldest images offloaded to placeholders to fit 1 MB')
  assert.match(latestCustomBody, /data:image\//, 'newest images still delivered inline within the 1 MB budget')

  // 2. Verify Viva's `pasted/` original is 100% untouched AND Official DeepSeek (`deepseek-official`) is completely unaffected:
  const keptPath = imageStore.pathOf(kept.id)
  assert.ok(keptPath, 'pasted/ image exists on disk')
  const diskBytes = fs.readFileSync(keptPath)
  assert.equal(diskBytes.equals(hiResBuf), true, 'pasted/ keeps byte-identical lossless original for task forwarding')
  const forwardedForTask = [{ data: diskBytes.toString('base64'), mimeType: kept.mimeType }]

  const task = await agent.startTask()
  assert.equal(task.ok, true)
  await agent.setConfig('model', modelValue({ provider: 'deepseek-official', model: 'deepseek-flash' }))
  const dsBefore = llm.requests.length
  await agent.prompt('切换到官方渠道发高清原图', forwardedForTask)
  assert.deepEqual(events.filter(e => e.type === 'error'), [])
  assert.ok(llm.requests.length > dsBefore, 'DeepSeek official handled the turn directly')
  const dsPayload = JSON.stringify(llm.requests.at(-1))
  assert.doesNotMatch(dsPayload, /VIVA_REQUEST_BODY_TOO_LARGE/)

  // 3. Raise `custom-gw` to 10 MB, start a fresh topic with multi-image history (~1.5 MB),
  //    then lower `maxRequestMb` back to 1 MB, relaunch DSH, and resume that exact topic:
  await agent.dispose()
  currentMaxRequestMb = 10
  relaunch()

  const agent10Mb = bridge()
  await agent10Mb.start()
  await agent10Mb.setConfig('model', modelValue({ provider: 'custom-gw', model: 'gw-vision-1m' }))
  const resumedTopicId = agent10Mb.currentSession()
  assert.ok(resumedTopicId)

  gateway.captured.length = 0
  await agent10Mb.prompt(
    '先在 10MB 上限下存入 6 张复杂大图',
    tenImages.slice(0, 6).map(({ base64, mimeType }) => ({ data: base64, mimeType })),
  )
  assert.deepEqual(events.filter(e => e.type === 'error'), [])
  const sizeAt10Mb = Math.max(...gateway.captured.map(c => c.rawBytes))
  assert.ok(sizeAt10Mb > 1_000_000, `under 10 MB limit all 6 images fit inline without offload (${sizeAt10Mb} bytes > 1 MB)`)

  // Now lower `maxRequestMb` to 1 MB in settings -> relaunch DSH -> resume the exact same topic!
  await agent10Mb.dispose()
  currentMaxRequestMb = 1
  relaunch()

  gateway.captured.length = 0
  events.length = 0
  const agentResumed1Mb = bridge()
  await agentResumed1Mb.start({ resumeSessionId: resumedTopicId })
  await agentResumed1Mb.setConfig('model', modelValue({ provider: 'custom-gw', model: 'gw-vision-1m' }))
  await agentResumed1Mb.prompt('下调到 1MB 后继续同一个话题追问')

  assert.deepEqual(events.filter(e => e.type === 'error'), [])
  assert.ok(gateway.captured.length >= 2)
  for (const call of gateway.captured) {
    assert.ok(
      call.rawBytes <= 1_000_000,
      `resumed topic after lowering maxRequestMb to 1 MB must cap every HTTP request <= 1,000,000 bytes, got ${call.rawBytes}`,
    )
  }
  assert.equal(replies(events).filter(Boolean).length > 0, true, 'resumed topic settles cleanly once without duplicate delivery')
})

test('anthropic-messages prefixDigest tracking omits invalidated signed/redacted thinking after prefix rewrite while retaining newly signed turns', async (t) => {
  const originalFetch = globalThis.fetch
  const wireCalls: Array<{ bytes: number, hasThinking: boolean }> = []
  let emitSignedThinking = true

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawBody = init?.body !== undefined
      ? (typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body as Uint8Array))
      : input instanceof Request
        ? Buffer.from(await input.arrayBuffer())
        : Buffer.alloc(0)
    const parsed = JSON.parse(rawBody.toString('utf8')) as {
      model?: string
      messages?: Array<{ role?: string, content?: unknown }>
    }
    const hasThinking = (parsed.messages ?? []).some(msg => (
      Array.isArray(msg.content)
      && msg.content.some((part: { type?: string }) => part.type === 'thinking' || part.type === 'redacted_thinking')
    ))
    wireCalls.push({ bytes: rawBody.length, hasThinking })

    const model = String(parsed.model ?? 'claude-custom')
    const events: string[] = []
    const pushEvent = (type: string, payload: Record<string, unknown>) => {
      events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
    }
    pushEvent('message_start', {
      message: {
        id: 'msg_anth_sig',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 40, output_tokens: 1 },
      },
    })
    let blockIdx = 0
    if (emitSignedThinking) {
      const longThinking = '深度架构推理分析'.repeat(4_400) // ~105 KB UTF-8
      pushEvent('content_block_start', { index: blockIdx, content_block: { type: 'thinking', thinking: '' } })
      pushEvent('content_block_delta', { index: blockIdx, delta: { type: 'thinking_delta', thinking: longThinking } })
      pushEvent('content_block_delta', { index: blockIdx, delta: { type: 'signature_delta', signature: 'sig-anth-v1-valid' } })
      pushEvent('content_block_stop', { index: blockIdx })
      blockIdx += 1
      pushEvent('content_block_start', { index: blockIdx, content_block: { type: 'redacted_thinking', data: 'R'.repeat(20_000) } })
      pushEvent('content_block_stop', { index: blockIdx })
      blockIdx += 1
    }
    pushEvent('content_block_start', { index: blockIdx, content_block: { type: 'text', text: '' } })
    pushEvent('content_block_delta', { index: blockIdx, delta: { type: 'text_delta', text: '简短结论' } })
    pushEvent('content_block_stop', { index: blockIdx })
    pushEvent('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 16 } })
    pushEvent('message_stop', {})

    return new Response(events.join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const customProviders: Provider[] = [{
    id: 'custom-2',
    name: 'Anthropic Intranet',
    api: 'anthropic-messages',
    baseURL: 'http://127.0.0.1:9',
    key: GATEWAY_KEY,
    maxRequestMb: 1,
    models: [{ id: 'claude-custom', contextWindow: 1_000_000, maxTokens: 16_384, image: true }],
  }]
  const limits = providerRequestLimits(customProviders)
  const spec = limits['custom-2']!

  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  ctx.provide('credentials')
  ctx.provide('agents')
  ctx.provide('sessions')
  Object.assign(ctx, {
    credentials: { resolve: async () => ({ value: GATEWAY_KEY }) },
    agents: {},
    sessions: { get: () => undefined },
  })
  ctx.plugin(llmPiAi, { providers: piAiProviders(customProviders) as never })
  await new Promise(resolve => setImmediate(resolve))
  installRequestBodyGuard(ctx, { providerLimits: limits })

  const messages: GenerateOptions['messages'] = [
    createUserMessage({ content: [{ type: 'text', text: '最初的请求前缀（含旧图说明）' }], source: { kind: 'user' } }),
  ]

  // Run 8 guarded turns (~990 KB with valid prefixDigest -> all 8 fit under 1 MB with signed thinking intact):
  for (let turn = 0; turn < 8; turn += 1) {
    const content = []
    let replayState: unknown
    for await (const chunk of llm.stream({ provider: 'custom-2', model: 'claude-custom', messages })) {
      if (chunk.type === 'block-end') content.push(chunk.block)
      if (chunk.type === 'finish') {
        assert.equal(
          chunk.reason.kind,
          'stop',
          `turn ${turn + 1} must pass 1 MB gate (${chunk.reason.kind === 'error' ? chunk.reason.failure.message : 'ok'})`,
        )
        replayState = chunk.replayState
      }
    }
    const env = replayState as { response?: { prefixDigest?: string } } | undefined
    assert.ok(env?.response?.prefixDigest, 'adapter recorded prefixDigest on Anthropic response')
    messages.push(
      createAssistantMessage({ content, source: { provider: 'custom-2', model: 'claude-custom', replayState: replayState as never } }),
      createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }),
    )
  }
  assert.equal(wireCalls.at(-1)?.hasThinking, true, 'matching prefixDigest replays signed thinking')
  assert.ok((wireCalls.at(-1)?.bytes ?? 0) > 800_000)

  // Append one more signed assistant turn so raw signed thinking exceeds 1 MB (> 1.1 MB if unstripped),
  // then rewrite `messages[0]` (simulating `image/offload` placeholder or compaction prefix rewrite):
  const lastAssistant = messages[messages.length - 2]!
  assert.equal(lastAssistant.role, 'assistant')
  messages.push(
    createAssistantMessage({
      content: lastAssistant.content,
      source: {
        provider: lastAssistant.source.provider,
        model: lastAssistant.source.model,
        ...(lastAssistant.source.replayState === undefined ? {} : { replayState: lastAssistant.source.replayState }),
      },
    }),
    createUserMessage({ content: [{ type: 'text', text: '继续追问' }], source: { kind: 'user' } }),
  )
  messages[0] = createUserMessage({
    content: [{ type: 'text', text: '最初请求的图片已经换成占位文本' }],
    source: { kind: 'user' },
  })

  emitSignedThinking = false
  const info = await llm.resolveModelInfo('custom-2', 'claude-custom')
  const requestAfterRewrite: GenerateOptions = { provider: 'custom-2', model: 'claude-custom', messages }
  const measuredAfterRewrite = await measureOutboundRequestBytes(ctx, requestAfterRewrite, spec, info)
  assert.ok(measuredAfterRewrite)
  assert.ok(
    measuredAfterRewrite.totalBytes < 5_000,
    `invalidated Anthropic signed thinking must be excluded after prefix change, got ${measuredAfterRewrite.totalBytes}`,
  )

  const callsBeforeRewriteSend = wireCalls.length
  for (const req of [requestAfterRewrite, { ...requestAfterRewrite, purpose: 'compaction' as const }]) {
    let finishKind: string | undefined
    for await (const chunk of llm.stream(req)) {
      if (chunk.type === 'finish') finishKind = chunk.reason.kind
    }
    assert.equal(finishKind, 'stop', 'both chat and compaction requests pass the 1 MB gate after prefix rewrite')
  }
  assert.equal(wireCalls.length - callsBeforeRewriteSend, 2)
  assert.equal(wireCalls.at(-1)?.hasThinking, false, 'adapter also stripped invalidated signed thinking on wire')
  assert.ok(measuredAfterRewrite.totalBytes >= (wireCalls.at(-1)?.bytes ?? 0))

  // Now generate a fresh signed turn AFTER the prefix rewrite and verify the next turn counts ONLY the new signed thinking:
  emitSignedThinking = true
  const freshBlocks = []
  let freshReplayState: unknown
  for await (const chunk of llm.stream(requestAfterRewrite)) {
    if (chunk.type === 'block-end') freshBlocks.push(chunk.block)
    if (chunk.type === 'finish') freshReplayState = chunk.replayState
  }
  messages.push(
    createAssistantMessage({
      content: freshBlocks,
      source: { provider: 'custom-2', model: 'claude-custom', replayState: freshReplayState as never },
    }),
    createUserMessage({ content: [{ type: 'text', text: '再追问一轮' }], source: { kind: 'user' } }),
  )
  emitSignedThinking = false
  const nextReq: GenerateOptions = { provider: 'custom-2', model: 'claude-custom', messages }
  const measuredWithFreshTurn = await measureOutboundRequestBytes(ctx, nextReq, spec, info)
  assert.ok(measuredWithFreshTurn)
  assert.ok(
    measuredWithFreshTurn.totalBytes > 120_000 && measuredWithFreshTurn.totalBytes < 200_000,
    `fresh post-rewrite signed thinking is retained while earlier stale turns stay excluded (got ${measuredWithFreshTurn.totalBytes})`,
  )
  for await (const chunk of llm.stream(nextReq)) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.equal(wireCalls.at(-1)?.hasThinking, true)
  assert.ok(measuredWithFreshTurn.totalBytes >= (wireCalls.at(-1)?.bytes ?? 0))
})

test('deleting historical custom Provider A aligns Guard and DSH replay degradation in both directions on Anthropic Provider B', async (t) => {
  const originalFetch = globalThis.fetch
  const wireCalls: Array<{ url: string, bytes: number, hasThinking: boolean }> = []
  let anthropicThinkingChars = 42_000 // ~1.01 MB UTF-8 when repeated with Chinese prose

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const rawBody = init?.body !== undefined
      ? (typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body as Uint8Array))
      : input instanceof Request
        ? Buffer.from(await input.arrayBuffer())
        : Buffer.alloc(0)
    const parsed = JSON.parse(rawBody.toString('utf8')) as {
      model?: string
      messages?: Array<{ role?: string, content?: unknown }>
    }

    if (url.includes('/chat/completions')) {
      wireCalls.push({ url, bytes: rawBody.length, hasThinking: false })
      const body = 'data: {"id":"c-a","object":"chat.completion.chunk","created":1,"model":"gpt-a","choices":[{"index":0,"delta":{"role":"assistant","content":"来自渠道 A 的历史回复"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const hasThinking = (parsed.messages ?? []).some(msg => (
      Array.isArray(msg.content)
      && msg.content.some((part: { type?: string }) => part.type === 'thinking' || part.type === 'redacted_thinking')
    ))
    wireCalls.push({ url, bytes: rawBody.length, hasThinking })

    const model = String(parsed.model ?? 'claude-b')
    const events: string[] = []
    const pushEvent = (type: string, payload: Record<string, unknown>) => {
      events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
    }
    pushEvent('message_start', {
      message: {
        id: 'msg_b',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 1 },
      },
    })
    let idx = 0
    if (anthropicThinkingChars > 0) {
      pushEvent('content_block_start', { index: idx, content_block: { type: 'thinking', thinking: '' } })
      pushEvent('content_block_delta', { index: idx, delta: { type: 'thinking_delta', thinking: '思'.repeat(anthropicThinkingChars * 8) } })
      pushEvent('content_block_delta', { index: idx, delta: { type: 'signature_delta', signature: 'sig-b-valid' } })
      pushEvent('content_block_stop', { index: idx })
      idx += 1
    }
    pushEvent('content_block_start', { index: idx, content_block: { type: 'text', text: '' } })
    pushEvent('content_block_delta', { index: idx, delta: { type: 'text_delta', text: '渠道 B 回复' } })
    pushEvent('content_block_stop', { index: idx })
    pushEvent('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } })
    pushEvent('message_stop', {})
    return new Response(events.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const providerA: Provider = {
    id: 'custom-a',
    name: 'OpenAI A',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:9/v1',
    key: GATEWAY_KEY,
    maxRequestMb: 1,
    models: [{ id: 'gpt-a', contextWindow: 262_144, maxTokens: 8_192, image: true }],
  }
  const providerB: Provider = {
    id: 'custom-b',
    name: 'Anthropic B',
    api: 'anthropic-messages',
    baseURL: 'http://127.0.0.1:9',
    key: GATEWAY_KEY,
    maxRequestMb: 1,
    models: [{ id: 'claude-b', contextWindow: 1_000_000, maxTokens: 16_384, image: true }],
  }

  const mountWithProviders = async (providers: readonly Provider[]) => {
    const ctx = new Context()
    const llm = new LlmRuntime(ctx)
    const limits = providerRequestLimits(providers)
    ctx.provide('credentials')
    ctx.provide('agents')
    ctx.provide('sessions')
    Object.assign(ctx, {
      credentials: { resolve: async () => ({ value: GATEWAY_KEY }) },
      agents: {},
      sessions: { get: () => undefined },
    })
    ctx.plugin(llmPiAi, { providers: piAiProviders(providers) as never })
    await new Promise(resolve => setImmediate(resolve))
    installRequestBodyGuard(ctx, { providerLimits: limits })
    return { ctx, llm, limits }
  }

  // Phase 1: Both Provider A and Provider B exist; generate 1 turn on A, then 1 heavy (>1 MB) signed turn on B:
  const both = await mountWithProviders([providerA, providerB])
  const messages: GenerateOptions['messages'] = [
    createUserMessage({ content: [{ type: 'text', text: '先问渠道 A' }], source: { kind: 'user' } }),
  ]
  {
    const blocks = []
    let rs: unknown
    for await (const c of both.llm.stream({ provider: 'custom-a', model: 'gpt-a', messages })) {
      if (c.type === 'block-end') blocks.push(c.block)
      if (c.type === 'finish') rs = c.replayState
    }
    messages.push(
      createAssistantMessage({ content: blocks, source: { provider: 'custom-a', model: 'gpt-a', replayState: rs as never } }),
      createUserMessage({ content: [{ type: 'text', text: '切到渠道 B' }], source: { kind: 'user' } }),
    )
  }
  {
    const blocks = []
    let rs: unknown
    for await (const c of both.llm.stream({ provider: 'custom-b', model: 'claude-b', messages })) {
      if (c.type === 'block-end') blocks.push(c.block)
      if (c.type === 'finish') {
        assert.equal(c.reason.kind, 'stop')
        rs = c.replayState
      }
    }
    messages.push(
      createAssistantMessage({ content: blocks, source: { provider: 'custom-b', model: 'claude-b', replayState: rs as never } }),
      createUserMessage({ content: [{ type: 'text', text: '删除 A 后继续在 B 追问' }], source: { kind: 'user' } }),
    )
  }

  // Phase 2: Delete Provider A! `forAdapter` degrades A's history message to foreign (no replayState),
  // invalidating B's earlier >1 MB signed thinking. Guard must ALSO degrade A -> measure < 5 KB -> allow send!
  const onlyB = await mountWithProviders([providerB])
  const infoB = await onlyB.llm.resolveModelInfo('custom-b', 'claude-b')
  const specB = onlyB.limits['custom-b']!

  const reqAfterDeleteA: GenerateOptions = { provider: 'custom-b', model: 'claude-b', messages }
  const measuredStaleB = await measureOutboundRequestBytes(onlyB.ctx, reqAfterDeleteA, specB, infoB)
  assert.ok(measuredStaleB)
  assert.ok(
    measuredStaleB.totalBytes < 5_000,
    `after deleting Provider A, B's pre-deletion >1 MB signed thinking must be omitted, got ${measuredStaleB.totalBytes}`,
  )

  // Generate a NEW >1 MB signed thinking response on B *after* A was deleted:
  wireCalls.length = 0
  const postDeleteBlocks = []
  let postDeleteRs: unknown
  for await (const c of onlyB.llm.stream(reqAfterDeleteA)) {
    if (c.type === 'block-end') postDeleteBlocks.push(c.block)
    if (c.type === 'finish') {
      assert.equal(c.reason.kind, 'stop', 'chat after deleting A passes gate cleanly')
      postDeleteRs = c.replayState
    }
  }
  assert.equal(wireCalls.length, 1)
  assert.equal(wireCalls[0]!.hasThinking, false, 'adapter stripped B pre-deletion thinking on wire')

  // Phase 3: Now B's post-deletion >1 MB signed thinking IS valid over degraded A -> Guard must count it (>1 MB) and block!
  messages.push(
    createAssistantMessage({
      content: postDeleteBlocks,
      source: { provider: 'custom-b', model: 'claude-b', replayState: postDeleteRs as never },
    }),
    createUserMessage({ content: [{ type: 'text', text: '再发一轮' }], source: { kind: 'user' } }),
  )
  const reqPostDelete: GenerateOptions = { provider: 'custom-b', model: 'claude-b', messages }
  const measuredFreshPostDelete = await measureOutboundRequestBytes(onlyB.ctx, reqPostDelete, specB, infoB)
  assert.ok(measuredFreshPostDelete)
  assert.ok(
    measuredFreshPostDelete.totalBytes > 1_000_000,
    `B's post-deletion signed thinking (>1 MB) remains valid and must be counted, got ${measuredFreshPostDelete.totalBytes}`,
  )

  wireCalls.length = 0
  const blockedChunks = []
  for await (const c of onlyB.llm.stream(reqPostDelete)) blockedChunks.push(c)
  assert.equal(wireCalls.length, 0, 'Guard blocks >1 MB post-deletion signed thinking before wire send')
  const blockedFinish = blockedChunks.at(-1)
  assert.ok(blockedFinish && blockedFinish.type === 'finish' && blockedFinish.reason.kind === 'error')
  assert.equal(blockedFinish.reason.failure.code, VIVA_REQUEST_BODY_TOO_LARGE_CODE)
})

test('non-passthrough RGBA PNGs whose WebP fallback exceeds max(ref.bytes, target.maxBytes, pixels * 0.75) resolve exact variant bytes and block >1MB sends', async (t) => {
  const { dir: tmpHome, defer } = scratch(t, 'viva-rgba-bound-')
  const originalFetch = globalThis.fetch
  const wireBytes: number[] = []

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawBody = init?.body !== undefined
      ? (typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : Buffer.from(init.body as Uint8Array))
      : input instanceof Request
        ? Buffer.from(await input.arrayBuffer())
        : Buffer.alloc(0)
    wireBytes.push(rawBody.length)
    const body = 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch

  defer(() => {
    globalThis.fetch = originalFetch
  })

  // Build two 512x512 RGBA PNGs with 4-bit-per-pixel palette entropy (~150 KB in PNG deflate,
  // strictly between `target.maxBytes` = 95,000 and `512 * 512 * 0.75` = 196,608) whose high-frequency
  // RGB + alpha jumps cause Sharp's WebP Q60 fallback to expand each image to >260 KB!
  const makeExpandingRgbaPng = (seed: number): Buffer => {
    const w = 512
    const h = 512
    const rowBytes = 1 + w * 4
    const raw = Buffer.alloc(rowBytes * h)
    let s = (seed ^ 0x9e3779b9) >>> 0
    const palette = Array.from({ length: 8 }, (_, idx) => [
      (idx * 97 + 19) & 0xff,
      (idx * 151 + 73) & 0xff,
      (idx * 211 + 137) & 0xff,
      (idx * 29 + 40) & 0xff,
    ] as const)
    for (let y = 0; y < h; y += 1) {
      const off = y * rowBytes
      raw[off] = 0
      for (let x = 0; x < w; x += 1) {
        s ^= s << 13
        s ^= s >>> 17
        s ^= s << 5
        const c = palette[(s >>> 0) & 7]!
        const p = off + 1 + x * 4
        raw[p] = c[0]
        raw[p + 1] = c[1]
        raw[p + 2] = c[2]
        raw[p + 3] = c[3]
      }
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8
    ihdr[9] = 6 // RGBA
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
  }

  const customProviders: Provider[] = [{
    id: 'custom-rgba',
    name: 'RGBA Gate',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:9/v1',
    key: GATEWAY_KEY,
    maxRequestMb: 1,
    models: [{ id: 'm1', contextWindow: 1_000_000, maxTokens: 16_384, image: true }],
  }]
  const limits = providerRequestLimits(customProviders)
  const spec = limits['custom-rgba']!

  const ctx = new Context()
  defer(async () => { await ctx.fiber.dispose() })
  const llm = new LlmRuntime(ctx)
  const sessionId = brandString<SessionId>('session-rgba')
  const imgSeq = SessionSeq(1)
  ctx.provide('credentials')
  ctx.provide('agents')
  ctx.provide('sessions')
  ctx.plugin(attachmentLocalPlugin, { dshHome: tmpHome })
  ctx.plugin(llmPiAi, { providers: piAiProviders(customProviders) as never })
  await new Promise(resolve => setImmediate(resolve))

  const attachments = ctx.get('attachments') as AttachmentStore
  const ref1 = await attachments.saveImage({ data: makeExpandingRgbaPng(101), mediaType: 'image/png' })
  const ref2 = await attachments.saveImage({ data: makeExpandingRgbaPng(202), mediaType: 'image/png' })
  assert.ok(ref1.bytes > 95_000 && ref1.bytes < 196_608, `expected ref1.bytes in (95000, 196608), got ${ref1.bytes}`)
  assert.ok(ref2.bytes > 95_000 && ref2.bytes < 196_608, `expected ref2.bytes in (95000, 196608), got ${ref2.bytes}`)

  const fakeSession = {
    id: sessionId,
    surface: { nodes: [imgSeq], contentGeneration: 0, replaceGeneration: 0 },
    eventAt: (seq: SessionSeq) => (seq === imgSeq ? { seq: imgSeq, type: 'user/message' } : undefined),
    deriveEventMessage: () => ({
      id: brandString<MessageId>('msg_rgba'),
      role: 'user',
      content: [{ type: 'image', attachment: ref1 }, { type: 'image', attachment: ref2 }],
    }),
  }
  Object.assign(ctx, {
    credentials: { resolve: async () => ({ value: GATEWAY_KEY }) },
    agents: {},
    sessions: { get: (id: SessionId) => (id === sessionId ? fakeSession : undefined) },
  })

  const messages: GenerateOptions['messages'] = [
    createUserMessage({
      content: [
        { type: 'text', text: 'x'.repeat(370_000) },
        { type: 'image', attachment: ref1 },
        { type: 'image', attachment: ref2 },
      ],
      source: { kind: 'user' },
    }),
  ]
  const request: GenerateOptions = { provider: 'custom-rgba', model: 'm1', sessionId, messages }

  // First confirm actual adapter wire bytes without guard exceed 1,000,000 bytes:
  for await (const _chunk of llm.stream(request)) { /* drain */ }
  assert.equal(wireBytes.length, 1)
  const actualWire = wireBytes[0]!
  assert.ok(actualWire > 1_000_000, `expected actual wire bytes > 1,000,000, got ${actualWire}`)

  // Now verify `measureOutboundRequestBytes` and `installRequestBodyGuard` catch it before sending:
  const info = await llm.resolveModelInfo('custom-rgba', 'm1')
  const measured = await measureOutboundRequestBytes(ctx, request, spec, info)
  assert.ok(measured)
  assert.ok(measured.totalBytes >= actualWire, `measured (${measured.totalBytes}) must upper-bound actual wire (${actualWire})`)

  installRequestBodyGuard(ctx, { providerLimits: limits })
  wireBytes.length = 0
  const chunks = []
  for await (const chunk of llm.stream(request)) chunks.push(chunk)
  assert.equal(wireBytes.length, 0, 'guard intercepts >1 MB request before any HTTP send')
  const finish = chunks.at(-1)
  assert.ok(finish && finish.type === 'finish' && finish.reason.kind === 'error')
  assert.equal(finish.reason.failure.code, IMAGE_OFFLOAD_REQUIRED_CODE)
  assert.equal(finish.reason.failure.offloadImages, 1)
})
