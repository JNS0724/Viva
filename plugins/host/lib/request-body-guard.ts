import { createHash } from 'node:crypto'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type {
  AttachmentId,
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-fs'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  contentHasFile,
  contentHasImage,
  offloadedImageText,
  projectImagesForTextModel,
  projectToolUpdates,
  requestImageHandleText,
  resolveImageAttachmentAccess,
  type AssistantMessage as HarnessAssistantMessage,
  type ContentBlock,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type Message,
  type RequestMessage,
  type StreamChunk,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  VIVA_REQUEST_BODY_TOO_LARGE_CODE,
  formatVivaBodyLimitError,
  isHttpPayloadTooLargeError,
  tagVivaCustomHttp413,
  type ProviderRequestLimitSpec,
} from '../../../src/shared/provider-request-limits.ts'

export const DEFAULT_MAX_HTTP_413_RECOVERIES = 2

const ENVELOPE_OVERHEAD_BYTES = 512
const PREFIX_BINDING_SEED = 'dsh-llm-pi-ai/prefix-binding/v1'
const PREFIX_BOUND_API = 'anthropic-messages'
const COMPLETIONS_REASONING_FIELDS = new Set(['reasoning_content', 'reasoning', 'reasoning_text'])
const VALID_REPLAY_STOP_REASONS = new Set(['stop', 'length', 'toolUse', 'error', 'aborted'])
const ANTHROPIC_TOOL_PLACEHOLDER: ToolSchema = {
  name: 'DeferredToolPlaceholder',
  description: 'Reserved placeholder that keeps deferred tool loading active; never call this tool.',
  parameters: { type: 'object', properties: {} },
}

export interface RequestBodyGuardOptions {
  readonly providerLimits?: Readonly<Record<string, ProviderRequestLimitSpec>>
  readonly maxHttp413Recoveries?: number
}

export interface RequestBodyMeasurement {
  readonly totalBytes: number
  readonly nonImageBytes: number
  readonly retainedImageSavings: readonly number[]
}

interface StepGuardState {
  readonly turn: number
  readonly step: number
  compactedOverflow: boolean
  http413ImageOffloads: number
}

interface OffloadGenerationGuard {
  chatContentGeneration?: number
  compactionContentGeneration?: number
}

interface ReplayBlockMeta {
  readonly type: 'text' | 'reasoning' | 'tool-call'
  readonly textSignature?: string
  readonly thinkingSignature?: string
  readonly thoughtSignature?: string
  readonly namespace?: string
  readonly redacted?: boolean
}

type PiAssistantContentBlock =
  | { readonly type: 'text'; readonly text: string; readonly textSignature?: string }
  | { readonly type: 'thinking'; readonly thinking: string; readonly thinkingSignature?: string; readonly redacted?: boolean }
  | {
    readonly type: 'toolCall'
    readonly id: string
    readonly name: string
    readonly arguments: Record<string, unknown>
    readonly thoughtSignature?: string
    readonly namespace?: string
  }

interface ReconstructedPiAssistant {
  readonly piMessage: {
    readonly role: 'assistant'
    readonly content: readonly PiAssistantContentBlock[]
    readonly api: string
    readonly provider: string
    readonly model: string
    readonly responseModel?: string
    readonly responseId?: string
    readonly providerThinkingLevel?: string
    readonly usage: ReturnType<typeof emptyPiUsage>
    readonly stopReason: string
    readonly timestamp: 0
  }
  readonly replayBlocks: readonly ReplayBlockMeta[] | null
  readonly recordedPrefixDigest?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function chainPrefixDigest(previous: string, value: unknown): string {
  return createHash('sha256').update(previous).update('\0').update(JSON.stringify(value)).digest('hex')
}

function emptyPiUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function parseToolArgsForWire(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isPlainObject(parsed)) return parsed
  } catch {
    // pi-ai degrades malformed historical tool arguments to `{}`
  }
  return {}
}

function isSignedPiThinking(block: PiAssistantContentBlock): boolean {
  return block.type === 'thinking' && (block.redacted === true || (block.thinkingSignature ?? '').length > 0)
}

function buildForeignPiAssistant(message: HarnessAssistantMessage): ReconstructedPiAssistant | 'unsupported' {
  const content: PiAssistantContentBlock[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    } else if (block.type === 'reasoning') {
      content.push({ type: 'thinking', thinking: block.text })
    } else if (block.type === 'tool-call') {
      content.push({
        type: 'toolCall',
        id: block.id,
        name: block.name,
        arguments: parseToolArgsForWire(block.arguments),
      })
    } else if (block.type === 'image') {
      return 'unsupported'
    }
  }
  return {
    piMessage: {
      role: 'assistant',
      content,
      api: 'dsh-foreign',
      provider: message.source.provider,
      model: message.source.model,
      usage: emptyPiUsage(),
      stopReason: content.some(piece => piece.type === 'toolCall') ? 'toolUse' : 'stop',
      timestamp: 0,
    },
    replayBlocks: null,
  }
}

/**
 * Resolve the set of currently registered provider routes that share the same `LlmAdapter`
 * instance as `targetProvider`, matching `dsh-llm`'s `forAdapter` filter:
 * `this.adapters.get(source.provider)?.adapter === adapter`.
 * Historical assistant messages from deleted custom providers or other adapters (`deepseek-official`)
 * have their `replayState` stripped by `forAdapter` before `toPiContext` / `bindThinkingToPrefix` runs.
 */
function resolveSameAdapterProviders(ctx: Context, targetProvider: string): ReadonlySet<string> {
  const llm = ctx.get('llm')
  if (llm === undefined) return new Set([targetProvider])
  const activeIds = new Set(llm.listProviders().map(info => info.id))
  if (!activeIds.has(targetProvider)) return new Set([targetProvider])
  const directory = llm.listConfigurableProviders()
  const targetEntry = directory.find(entry => entry.provider === targetProvider)
  if (targetEntry === undefined) return new Set([targetProvider])
  const owned = new Set<string>([targetProvider])
  for (const entry of directory) {
    if (entry.settingsNs === targetEntry.settingsNs && activeIds.has(entry.provider)) {
      owned.add(entry.provider)
    }
  }
  return owned
}

/**
 * Reconstruct a `pi-ai` assistant history entry identically to `dsh-llm` (`forAdapter`) +
 * `dsh-llm-pi-ai/src/replay.ts` (`toPiAssistant`), preserving exact property insertion order
 * for `prefix-binding/v1` digests.
 */
function reconstructPiAssistant(
  message: HarnessAssistantMessage,
  sameAdapterProviders: ReadonlySet<string>,
): ReconstructedPiAssistant | 'unsupported' {
  const source = message.source
  if (!sameAdapterProviders.has(source.provider)) return buildForeignPiAssistant(message)
  const rawState = source.replayState
  if (rawState === undefined) return buildForeignPiAssistant(message)
  if (!isPlainObject(rawState)) return buildForeignPiAssistant(message)
  const response = rawState.response
  const blocks = rawState.blocks
  if (!isPlainObject(response) || !Array.isArray(blocks)) return buildForeignPiAssistant(message)
  if (
    response.kind !== 'pi-ai'
    || response.version !== 2
    || typeof response.api !== 'string' || response.api.length === 0
    || typeof response.provider !== 'string' || response.provider.length === 0
    || typeof response.model !== 'string' || response.model.length === 0
    || !VALID_REPLAY_STOP_REASONS.has(String(response.stopReason))
    || (response.responseModel !== undefined && typeof response.responseModel !== 'string')
    || (response.responseId !== undefined && typeof response.responseId !== 'string')
    || (response.providerThinkingLevel !== undefined && typeof response.providerThinkingLevel !== 'string')
    || (response.prefixDigest !== undefined && typeof response.prefixDigest !== 'string')
    || response.provider !== source.provider
    || response.model !== source.model
    || blocks.length !== message.content.length
  ) {
    return buildForeignPiAssistant(message)
  }

  const replayBlocks: ReplayBlockMeta[] = []
  const piContent: PiAssistantContentBlock[] = []
  for (const [idx, rawBlock] of blocks.entries()) {
    const contentBlock = message.content[idx]
    if (!isPlainObject(rawBlock) || contentBlock === undefined || rawBlock.type !== contentBlock.type) {
      return buildForeignPiAssistant(message)
    }
    if (rawBlock.type !== 'text' && rawBlock.type !== 'reasoning' && rawBlock.type !== 'tool-call') {
      return buildForeignPiAssistant(message)
    }
    for (const sig of ['textSignature', 'thinkingSignature', 'thoughtSignature', 'namespace'] as const) {
      if (rawBlock[sig] !== undefined && typeof rawBlock[sig] !== 'string') {
        return buildForeignPiAssistant(message)
      }
    }
    if (rawBlock.redacted !== undefined && typeof rawBlock.redacted !== 'boolean') {
      return buildForeignPiAssistant(message)
    }
    const meta: ReplayBlockMeta = {
      type: rawBlock.type,
      ...(typeof rawBlock.textSignature === 'string' ? { textSignature: rawBlock.textSignature } : {}),
      ...(typeof rawBlock.thinkingSignature === 'string' ? { thinkingSignature: rawBlock.thinkingSignature } : {}),
      ...(typeof rawBlock.thoughtSignature === 'string' ? { thoughtSignature: rawBlock.thoughtSignature } : {}),
      ...(typeof rawBlock.namespace === 'string' ? { namespace: rawBlock.namespace } : {}),
      ...(typeof rawBlock.redacted === 'boolean' ? { redacted: rawBlock.redacted } : {}),
    }
    replayBlocks.push(meta)
    if (contentBlock.type === 'text') {
      piContent.push({
        type: 'text',
        text: contentBlock.text,
        ...(meta.textSignature !== undefined ? { textSignature: meta.textSignature } : {}),
      })
    } else if (contentBlock.type === 'reasoning') {
      piContent.push({
        type: 'thinking',
        thinking: contentBlock.text,
        ...(meta.thinkingSignature !== undefined ? { thinkingSignature: meta.thinkingSignature } : {}),
        ...(meta.redacted !== undefined ? { redacted: meta.redacted } : {}),
      })
    } else if (contentBlock.type === 'tool-call') {
      piContent.push({
        type: 'toolCall',
        id: contentBlock.id,
        name: contentBlock.name,
        arguments: parseToolArgsForWire(contentBlock.arguments),
        ...(meta.thoughtSignature !== undefined ? { thoughtSignature: meta.thoughtSignature } : {}),
        ...(meta.namespace !== undefined ? { namespace: meta.namespace } : {}),
      })
    } else {
      return buildForeignPiAssistant(message)
    }
  }

  return {
    piMessage: {
      role: 'assistant',
      content: piContent,
      api: response.api,
      provider: response.provider,
      model: response.model,
      ...(typeof response.responseModel === 'string' ? { responseModel: response.responseModel } : {}),
      ...(typeof response.responseId === 'string' ? { responseId: response.responseId } : {}),
      ...(typeof response.providerThinkingLevel === 'string' ? { providerThinkingLevel: response.providerThinkingLevel } : {}),
      usage: emptyPiUsage(),
      stopReason: String(response.stopReason),
      timestamp: 0,
    },
    replayBlocks,
    ...(typeof response.prefixDigest === 'string' ? { recordedPrefixDigest: response.prefixDigest } : {}),
  }
}

function measureAssistantMessageBytes(
  message: HarnessAssistantMessage,
  reconstructed: ReconstructedPiAssistant,
  targetProvider: string,
  targetModel: string,
  targetApi: string,
  retainAnthropicSignedThinking: boolean,
): number {
  const stopReason = reconstructed.piMessage.stopReason
  if (stopReason === 'error' || stopReason === 'aborted') return 0

  const isAnthropic = targetApi === PREFIX_BOUND_API
  const isResponses = targetApi === 'openai-responses'
  const isSameModel = reconstructed.replayBlocks !== null
    && reconstructed.piMessage.provider === targetProvider
    && reconstructed.piMessage.model === targetModel
    && reconstructed.piMessage.api === targetApi

  let bytes = 64
  let emittedBlocks = 0

  for (const [idx, block] of message.content.entries()) {
    const replayBlock = isSameModel ? reconstructed.replayBlocks?.[idx] : undefined
    if (block.type === 'text') {
      if (isAnthropic && block.text.trim().length === 0) continue
      emittedBlocks += 1
      const msgIdOverhead = replayBlock?.textSignature && isResponses ? 64 : 0
      bytes += utf8JsonBytes(block.text) + msgIdOverhead + 68
    } else if (block.type === 'reasoning') {
      // Cross-model or un-replayed reasoning is dropped completely by `transformMessages`.
      if (!isSameModel || replayBlock === undefined) continue
      const sig = replayBlock.thinkingSignature
      if (isResponses) {
        if (sig && sig.length > 0) {
          emittedBlocks += 1
          bytes += utf8JsonBytes(sig) + 32
        }
      } else if (isAnthropic) {
        const isSigned = replayBlock.redacted === true || (sig !== undefined && sig.length > 0)
        if (isSigned) {
          if (!retainAnthropicSignedThinking) continue
          emittedBlocks += 1
          if (replayBlock.redacted === true) {
            bytes += utf8JsonBytes(sig ?? '') + 48
          } else {
            bytes += utf8JsonBytes(block.text) + utf8JsonBytes(sig ?? '') + 64
          }
        } else if (block.text.trim().length > 0) {
          emittedBlocks += 1
          bytes += utf8JsonBytes(block.text) + 48
        }
      } else {
        // `openai-completions`: sends `reasoning_details` JSON array when signed as such,
        // or `block.text` under a recognized completions reasoning field name.
        if (sig && sig.trimStart().startsWith('[')) {
          emittedBlocks += 1
          bytes += utf8JsonBytes(sig) + 36
        } else if (sig && COMPLETIONS_REASONING_FIELDS.has(sig) && block.text.trim().length > 0) {
          emittedBlocks += 1
          bytes += utf8JsonBytes(block.text) + 36
        }
      }
    } else if (block.type === 'tool-call') {
      emittedBlocks += 1
      const parsedArgs = parseToolArgsForWire(block.arguments)
      // OpenAI Completions & Responses serialize tool arguments as a JSON string inside JSON.
      const argsBytes = isAnthropic
        ? utf8JsonBytes(parsedArgs)
        : utf8JsonBytes(JSON.stringify(parsedArgs))
      const sigBytes = replayBlock?.thoughtSignature ? utf8JsonBytes(replayBlock.thoughtSignature) + 32 : 0
      bytes += utf8JsonBytes(block.id) + utf8JsonBytes(block.name) + argsBytes + sigBytes + 180
    }
  }
  if (isAnthropic && emittedBlocks === 0) return 0
  return bytes
}

function flattenText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function splitLeadingSystemPrompt(options: GenerateOptions): {
  systemPrompt: string | undefined
  messages: readonly RequestMessage[]
} {
  const parts: string[] = []
  if (options.system) parts.push(options.system)
  let index = 0
  while (index < options.messages.length && options.messages[index]!.role === 'system') {
    const text = flattenText(options.messages[index]!.content)
    if (text) parts.push(text)
    index += 1
  }
  const joined = parts.filter(Boolean).join('\n\n')
  return {
    systemPrompt: joined || undefined,
    messages: options.messages.slice(index),
  }
}

function measureToolSchemaBytes(tool: ToolSchema): number {
  return utf8JsonBytes(tool.name) + utf8JsonBytes(tool.description) + utf8JsonBytes(tool.parameters) + 88
}

function replaceFilesUsingRuntime(
  messages: readonly RequestMessage[],
  fileText: (block: Extract<ContentBlock, { type: 'file' }>) => string,
): readonly RequestMessage[] {
  if (!messages.some(message => contentHasFile(message.content))) return messages
  return messages.map(message => {
    if (!contentHasFile(message.content)) return message
    return {
      ...message,
      content: message.content.map(block => (
        block.type === 'file' ? { type: 'text', text: fileText(block) } : block
      )),
    }
  })
}

function openToolRoundAssistantIndex(roles: readonly ('system' | 'user' | 'assistant' | 'toolResult')[]): number {
  let results = 0
  for (let index = roles.length - 1; index >= 0; index -= 1) {
    const role = roles[index]!
    if (role === 'assistant') return results > 0 ? index : -1
    if (role !== 'toolResult') return -1
    results += 1
  }
  return -1
}

/**
 * Replicate `dsh-llm-pi-ai/src/prefix-binding.ts` (`bindThinkingToPrefix`) to determine which
 * Anthropic Messages assistant turns retain their signed/redacted thinking under the current
 * reconstructed request prefix.
 */
function resolveAnthropicSignedThinkingRetention(params: {
  readonly systemPrompt: string | undefined
  readonly activeTools: readonly ToolSchema[]
  readonly messages: readonly RequestMessage[]
  readonly assistants: ReadonlyMap<HarnessAssistantMessage, ReconstructedPiAssistant>
  readonly supportsMidConvoSystem: boolean
  readonly manualThinking: boolean
  readonly resolveAccess: (ref: ImageAttachmentRef) => ReturnType<typeof resolveImageAttachmentAccess>
  readonly versions?: ReadonlyMap<AttachmentId, RequestImageAttachment>
}): Set<HarnessAssistantMessage> | 'needs-images' | 'unsupported' {
  const {
    systemPrompt,
    activeTools,
    messages,
    assistants,
    supportsMidConvoSystem,
    manualThinking,
    resolveAccess,
    versions,
  } = params

  let lastSignedAssistantMsgIndex = -1
  for (const [idx, msg] of messages.entries()) {
    if (msg.role !== 'assistant') continue
    const rec = assistants.get(msg)
    if (rec && rec.piMessage.api === PREFIX_BOUND_API && rec.piMessage.content.some(isSignedPiThinking)) {
      lastSignedAssistantMsgIndex = idx
    }
  }
  if (lastSignedAssistantMsgIndex < 0) return new Set()

  // Pre-compute emitted PiMessage roles for `openToolRoundAssistant`.
  const emittedEntries: Array<{
    readonly msgIndex: number
    readonly message: RequestMessage
    readonly role: 'system' | 'user' | 'assistant' | 'toolResult'
  }> = []
  for (const [msgIndex, message] of messages.entries()) {
    if (message.role === 'developer') {
      let hasAny = false
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) hasAny = true
        } else if (block.type === 'tool-addition') {
          if (!activeTools.some(tool => tool.name === block.toolName)) return 'unsupported'
          hasAny = true
        } else if (block.type === 'tool-removal') {
          hasAny = true
        } else {
          return 'unsupported'
        }
      }
      if (hasAny) emittedEntries.push({ msgIndex, message, role: 'system' })
    } else if (message.role === 'system') {
      if (message.content.some(block => block.type !== 'text')) return 'unsupported'
      const text = flattenText(message.content)
      if (text.length > 0) {
        emittedEntries.push({ msgIndex, message, role: supportsMidConvoSystem ? 'system' : 'user' })
      }
    } else if (message.role === 'assistant') {
      emittedEntries.push({ msgIndex, message, role: 'assistant' })
    } else if (message.role === 'tool') {
      emittedEntries.push({ msgIndex, message, role: 'toolResult' })
    } else {
      emittedEntries.push({ msgIndex, message, role: 'user' })
    }
  }

  const keptEmittedIndex = manualThinking
    ? openToolRoundAssistantIndex(emittedEntries.map(entry => entry.role))
    : -1

  const piTools = activeTools
    .filter(tool => !tool.deferLoading)
    .map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
  let digest = chainPrefixDigest(PREFIX_BINDING_SEED, {
    systemPrompt: systemPrompt ?? null,
    tools: piTools.length > 0 ? piTools : null,
  })

  const toolNames = new Map<string, string>()
  const retained = new Set<HarnessAssistantMessage>()

  for (const [emittedIndex, entry] of emittedEntries.entries()) {
    if (entry.msgIndex > lastSignedAssistantMsgIndex) break
    const { message } = entry

    if (message.role === 'developer') {
      const devMsg = message as Extract<Message, { role: 'developer' }>
      const content: Array<{ type: 'text'; text: string }> = []
      const toolsAdded: Array<{ name: string; description: string; parameters: ToolSchema['parameters'] }> = []
      const toolsRemoved: Array<{ name: string }> = []
      for (const block of devMsg.content) {
        if (block.type === 'text' && block.text.length > 0) {
          content.push({ type: 'text', text: block.text })
        } else if (block.type === 'tool-addition') {
          const tool = activeTools.find(item => item.name === block.toolName)!
          toolsAdded.push({ name: tool.name, description: tool.description, parameters: tool.parameters })
        } else if (block.type === 'tool-removal') {
          toolsRemoved.push({ name: block.toolName })
        }
      }
      digest = chainPrefixDigest(digest, {
        role: 'system',
        content,
        timestamp: 0,
        ...(toolsAdded.length === 0 ? {} : { toolsAdded }),
        ...(toolsRemoved.length === 0 ? {} : { toolsRemoved }),
      })
      continue
    }

    if (message.role === 'system') {
      const content = flattenText(message.content)
      if (supportsMidConvoSystem) {
        digest = chainPrefixDigest(digest, { role: 'system', content, timestamp: 0 })
      } else {
        const reminder = content.replaceAll('</system-reminder>', '<\\/system-reminder>')
        digest = chainPrefixDigest(digest, {
          role: 'user',
          content: `<system-reminder>\n${reminder}\n</system-reminder>`,
          timestamp: 0,
        })
      }
      continue
    }

    if (message.role === 'assistant') {
      const rec = assistants.get(message)!
      for (const block of rec.piMessage.content) {
        if (block.type === 'toolCall') toolNames.set(block.id, block.name)
      }
      let piMsg = rec.piMessage
      if (piMsg.api === PREFIX_BOUND_API && piMsg.content.some(isSignedPiThinking)) {
        if (emittedIndex === keptEmittedIndex || rec.recordedPrefixDigest === digest) {
          retained.add(message)
        } else {
          piMsg = { ...piMsg, content: piMsg.content.filter(block => !isSignedPiThinking(block)) }
        }
      }
      digest = chainPrefixDigest(digest, piMsg)
      continue
    }

    // `user` or `tool`
    const hasRetainedImage = message.content.some(block => block.type === 'image' && block.offloaded !== true)
    if (hasRetainedImage && versions === undefined) return 'needs-images'

    const parts: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
      } else if (block.type === 'image') {
        const access = resolveAccess(block.attachment)
        if (block.offloaded === true) {
          const text = offloadedImageText(block.attachment, access)
          if (text.length > 0) parts.push({ type: 'text', text })
        } else {
          const version = versions!.get(block.attachment.attachmentId)!
          parts.push({
            type: 'text',
            text: requestImageHandleText(block.attachment, version, access),
          })
          parts.push({
            type: 'image',
            data: Buffer.from(version.data).toString('base64'),
            mimeType: version.mediaType,
          })
        }
      }
    }

    const userOrToolContent = parts.every(part => part.type === 'text')
      ? parts.map(part => part.text).join('')
      : parts

    if (message.role === 'tool') {
      digest = chainPrefixDigest(digest, {
        role: 'toolResult',
        toolCallId: message.toolCallId,
        toolName: toolNames.get(message.toolCallId) ?? 'unknown',
        content: typeof userOrToolContent === 'string'
          ? [{ type: 'text', text: userOrToolContent || '(no output)' }]
          : userOrToolContent,
        isError: message.isError ?? false,
        timestamp: 0,
      })
    } else {
      digest = chainPrefixDigest(digest, {
        role: 'user',
        content: userOrToolContent,
        timestamp: 0,
      })
    }
  }

  return retained
}

/**
 * Exact zero-I/O passthrough condition from `dsh-attachment-local/src/request-image.ts`:
 * ONLY when `target.width >= ref.width && target.height >= ref.height && ref.bytes <= target.maxBytes`
 * is `readImageRequest` guaranteed to return `attachment.data` (`ref.bytes`) without re-encoding.
 * Re-encoded images (especially noisy RGBA WebP fallbacks) can exceed both `ref.bytes` and `target.maxBytes`,
 * so non-passthrough images always resolve their exact encoded size via `readImageRequest()`.
 */
function passthroughImageInlineBytes(
  ref: ImageAttachmentRef,
  target: ImageRequestTarget,
  access: ReturnType<typeof resolveImageAttachmentAccess>,
): number | null {
  if (target.width < ref.width || target.height < ref.height || ref.bytes > target.maxBytes) {
    return null
  }
  const handle = requestImageHandleText(ref, { width: ref.width, height: ref.height }, access)
  const base64Bytes = Math.ceil(ref.bytes / 3) * 4
  return (utf8JsonBytes(handle) + 36) + (base64Bytes + ref.mediaType.length + 80)
}

/**
 * Measure the conservative protocol-projected UTF-8 HTTP request body bytes for a
 * custom `llm-pi-ai` route (`openai-completions`, `openai-responses`, `anthropic-messages`).
 * Uses a provable zero-I/O passthrough fast path when small images clearly fit below `spec.maxBytes`,
 * and resolves exact `readImageRequest` variant sizes + Anthropic `prefixDigest` chains otherwise.
 */
export async function measureOutboundRequestBytes(
  ctx: Context,
  options: GenerateOptions,
  spec: ProviderRequestLimitSpec,
  modelInfo: LlmResolvedModelInfo,
): Promise<RequestBodyMeasurement | null> {
  let projectedMessages = replaceFilesUsingRuntime(
    options.messages,
    block => ctx.llm.fileRequestText(block.attachment),
  )

  if (
    modelInfo.inputModalities !== undefined
    && !modelInfo.inputModalities.includes('image')
    && projectedMessages.some(message => contentHasImage(message.content))
  ) {
    projectedMessages = projectImagesForTextModel(projectedMessages)
  }

  const projectedTools = projectToolUpdates(
    projectedMessages,
    options.tools,
    modelInfo.toolUpdate,
    options.toolHistory,
  )
  projectedMessages = projectedTools.messages

  let activeTools = projectedTools.tools ?? []
  if (
    spec.api === PREFIX_BOUND_API
    && modelInfo.toolUpdate === 'in-history'
    && activeTools.every(tool => tool.deferLoading === true)
    && projectedMessages.some(message => message.role === 'developer'
      && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal'))
  ) {
    activeTools = [ANTHROPIC_TOOL_PLACEHOLDER, ...activeTools]
  }

  const split = splitLeadingSystemPrompt({ ...options, messages: projectedMessages as RequestMessage[] })
  const sameAdapterProviders = resolveSameAdapterProviders(ctx, options.provider)

  // Collect retained images in user/tool messages and reconstruct assistant replay states;
  // let unsupported history shapes pass through so the adapter throws its own error.
  const uniqueRefs = new Map<AttachmentId, ImageAttachmentRef>()
  const assistants = new Map<HarnessAssistantMessage, ReconstructedPiAssistant>()
  for (const message of split.messages) {
    if (message.role === 'assistant') {
      if (contentHasImage(message.content)) return null
      const reconstructed = reconstructPiAssistant(message, sameAdapterProviders)
      if (reconstructed === 'unsupported') return null
      assistants.set(message, reconstructed)
      continue
    }
    if (message.role !== 'user' && message.role !== 'tool') {
      if (contentHasImage(message.content)) return null
      continue
    }
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        uniqueRefs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }

  const attachments: AttachmentStore | undefined = ctx.get('attachments')
  if (uniqueRefs.size > 0 && attachments === undefined) return null

  const resolveAccess = (ref: ImageAttachmentRef) => (
    attachments === undefined
      ? undefined
      : resolveImageAttachmentAccess(
        attachments,
        hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
        ref,
      )
  )

  const supportsMidConvoSystem = modelInfo.systemPromptUpdate === 'in-history'
  const effectiveEffort = options.reasoningEffort ?? modelInfo.reasoning?.defaultEffort
  const manualThinking = modelInfo.reasoning !== undefined
    && effectiveEffort !== undefined
    && String(effectiveEffort) !== 'off'

  let anthropicRetention: Set<HarnessAssistantMessage> | 'needs-images' | 'unsupported' = new Set()
  if (spec.api === PREFIX_BOUND_API) {
    anthropicRetention = resolveAnthropicSignedThinkingRetention({
      systemPrompt: split.systemPrompt,
      activeTools,
      messages: split.messages,
      assistants,
      supportsMidConvoSystem,
      manualThinking,
      resolveAccess,
    })
    if (anthropicRetention === 'unsupported') return null
  }

  let baseNonAssistantBytes = ENVELOPE_OVERHEAD_BYTES + utf8JsonBytes(options.model)
  if (split.systemPrompt !== undefined) {
    baseNonAssistantBytes += utf8JsonBytes(split.systemPrompt) + (spec.api === PREFIX_BOUND_API ? 84 : 40)
  }

  for (const tool of activeTools) {
    if (!tool.deferLoading) baseNonAssistantBytes += measureToolSchemaBytes(tool)
  }

  const retainedOccurrences: Array<{
    readonly ref: ImageAttachmentRef
    readonly access: ReturnType<typeof resolveImageAttachmentAccess>
    readonly offloadedBytes: number
    readonly passthroughSaving: number | null
  }> = []

  for (const message of split.messages) {
    if (message.role === 'developer') {
      baseNonAssistantBytes += 48
      for (const block of message.content) {
        if (block.type === 'text' && block.text.length > 0) {
          baseNonAssistantBytes += utf8JsonBytes(block.text) + 36
        } else if (block.type === 'tool-addition') {
          const added = activeTools.find(tool => tool.name === block.toolName)
          if (added) baseNonAssistantBytes += measureToolSchemaBytes(added)
        } else if (block.type === 'tool-removal') {
          baseNonAssistantBytes += utf8JsonBytes(block.toolName) + 96
        }
      }
      continue
    }

    if (message.role === 'system') {
      const content = flattenText(message.content)
      if (content.length > 0) {
        if (supportsMidConvoSystem) {
          baseNonAssistantBytes += utf8JsonBytes(content) + 44
        } else {
          const escaped = content.replaceAll('</system-reminder>', '<\\/system-reminder>')
          baseNonAssistantBytes += utf8JsonBytes(`<system-reminder>\n${escaped}\n</system-reminder>`) + 48
        }
      }
      continue
    }

    if (message.role === 'assistant') continue

    // `user` or `tool`
    baseNonAssistantBytes += message.role === 'tool' ? utf8JsonBytes(message.toolCallId) + 96 : 48
    let sawContent = false
    for (const block of message.content) {
      if (block.type === 'text') {
        if (block.text.length > 0) {
          sawContent = true
          baseNonAssistantBytes += utf8JsonBytes(block.text) + 36
        }
      } else if (block.type === 'image') {
        sawContent = true
        const access = resolveAccess(block.attachment)
        const placeholder = offloadedImageText(block.attachment, access)
        const offloadedBytes = utf8JsonBytes(placeholder) + 36
        baseNonAssistantBytes += offloadedBytes
        if (block.offloaded !== true) {
          const target = ctx.llm.imageRequestTarget(options.provider, options.model, block.attachment)
          const passthroughInline = passthroughImageInlineBytes(block.attachment, target, access)
          retainedOccurrences.push({
            ref: block.attachment,
            access,
            offloadedBytes,
            passthroughSaving: passthroughInline === null ? null : Math.max(1, passthroughInline - offloadedBytes),
          })
        }
      }
    }
    if (message.role === 'tool' && !sawContent) {
      baseNonAssistantBytes += utf8JsonBytes('(no output)') + 36
    }
  }

  const sumAssistantBytes = (retention: Set<HarnessAssistantMessage> | 'assume-retained'): number => {
    let sum = 0
    for (const [message, reconstructed] of assistants.entries()) {
      const retainSigned = retention === 'assume-retained' ? true : retention.has(message)
      sum += measureAssistantMessageBytes(
        message,
        reconstructed,
        options.provider,
        options.model,
        spec.api,
        retainSigned,
      )
    }
    return sum
  }

  if (retainedOccurrences.length === 0) {
    // With zero retained images, `anthropicRetention` is always an exact Set (never `'needs-images'`).
    const nonImageBytes = baseNonAssistantBytes + sumAssistantBytes(anthropicRetention as Set<HarnessAssistantMessage>)
    return { totalBytes: nonImageBytes, nonImageBytes, retainedImageSavings: [] }
  }

  // Provable zero-I/O fast path: only when every retained image satisfies DSH's passthrough
  // condition (`target >= source` and `ref.bytes <= target.maxBytes`) AND the conservative total fits.
  if (retainedOccurrences.every(item => item.passthroughSaving !== null)) {
    const passthroughSavings = retainedOccurrences.map(item => item.passthroughSaving!)
    const passthroughTotal = passthroughSavings.reduce((sum, item) => sum + item, 0)
    const conservativeNonImage = baseNonAssistantBytes + sumAssistantBytes(
      anthropicRetention === 'needs-images' ? 'assume-retained' : anthropicRetention,
    )
    if (conservativeNonImage + passthroughTotal <= spec.maxBytes) {
      return {
        totalBytes: conservativeNonImage + passthroughTotal,
        nonImageBytes: conservativeNonImage,
        retainedImageSavings: passthroughSavings,
      }
    }
  }

  // Exact path: resolve actual encoded request-image variants (and exact Anthropic `prefixDigest` if needed).
  const refs = [...uniqueRefs.values()]
  const loaded = await Promise.all(refs.map(ref => attachments!.readImageRequest(
    ref,
    ctx.llm.imageRequestTarget(options.provider, options.model, ref),
    options.signal,
  )))
  const versions = new Map<AttachmentId, RequestImageAttachment>()
  for (const [idx, ref] of refs.entries()) {
    versions.set(ref.attachmentId, loaded[idx]!)
  }

  let exactAnthropicRetention: Set<HarnessAssistantMessage>
  if (anthropicRetention === 'needs-images') {
    const resolved = resolveAnthropicSignedThinkingRetention({
      systemPrompt: split.systemPrompt,
      activeTools,
      messages: split.messages,
      assistants,
      supportsMidConvoSystem,
      manualThinking,
      resolveAccess,
      versions,
    })
    if (resolved === 'unsupported' || resolved === 'needs-images') return null
    exactAnthropicRetention = resolved
  } else {
    exactAnthropicRetention = anthropicRetention
  }

  const nonImageBytes = baseNonAssistantBytes + sumAssistantBytes(exactAnthropicRetention)
  const retainedImageSavings = retainedOccurrences.map(({ ref, access, offloadedBytes }) => {
    const version = versions.get(ref.attachmentId)!
    const handle = requestImageHandleText(ref, version, access)
    const base64Bytes = Math.ceil(version.bytes / 3) * 4
    const inlineBytes = (utf8JsonBytes(handle) + 36) + (base64Bytes + version.mediaType.length + 80)
    return Math.max(1, inlineBytes - offloadedBytes)
  })
  const exactTotalSavings = retainedImageSavings.reduce((sum, item) => sum + item, 0)
  return {
    totalBytes: nonImageBytes + exactTotalSavings,
    nonImageBytes,
    retainedImageSavings,
  }
}

function minimumImagesToOffload(retainedImageSavings: readonly number[], excessBytes: number): number {
  let saved = 0
  let count = 0
  for (const saving of retainedImageSavings) {
    if (saved >= excessBytes) break
    saved += saving
    count += 1
  }
  return count
}

function countSurfaceRetainedImages(session: Session, seqs: readonly SessionSeq[]): number {
  let count = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    if (!event || (event.type !== 'user/message' && event.type !== 'tool/result')) continue
    const derived = session.deriveEventMessage(event)
    if (!derived) continue
    for (const block of derived.content) {
      if (block.type === 'image' && block.offloaded !== true) count += 1
    }
  }
  return count
}

function offloadSurfaceViaSeam(
  ctx: Context,
  session: Session,
  count: number,
  signal: AbortSignal,
): boolean {
  if (count <= 0) return false
  return ctx.waterfall('compaction/summary-error', {
    session,
    sourceEventSeqs: session.surface.nodes,
    error: new LlmError(
      `HTTP 413 payload recovery offloading ${count} oldest image(s).`,
      IMAGE_OFFLOAD_REQUIRED_CODE,
      { offloadImages: count },
    ),
    signal,
  }, () => false)
}

function failureStream(code: string, message: string, offloadImages?: number): AsyncIterable<StreamChunk> {
  return (async function* (): AsyncIterable<StreamChunk> {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code,
          message,
          ...(offloadImages === undefined ? {} : { offloadImages }),
        },
      },
    }
  })()
}

/**
 * Install Viva's custom-provider outbound request-body gate (`llm/stream`) and
 * outer deterministic overflow / HTTP-413 recovery owner (`agent/request-error`).
 *
 * Official DeepSeek routes (`deepseek-official`, `deepseek-account`) are absent
 * from `providerLimits` and pass straight through untouched.
 */
export function installRequestBodyGuard(ctx: Context, options: RequestBodyGuardOptions = {}): void {
  const providerLimits = options.providerLimits ?? {}
  const maxHttp413Recoveries = options.maxHttp413Recoveries ?? DEFAULT_MAX_HTTP_413_RECOVERIES
  const stepStates = new WeakMap<Agent, StepGuardState>()
  const offloadGuards = new WeakMap<Session, OffloadGenerationGuard>()
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  function stateForStep(agent: Agent, turn: number, step: number): StepGuardState {
    const existing = stepStates.get(agent)
    if (existing && existing.turn === turn && existing.step === step) return existing
    const fresh: StepGuardState = { turn, step, compactedOverflow: false, http413ImageOffloads: 0 }
    stepStates.set(agent, fresh)
    return fresh
  }

  const disposeStream = ctx.on('llm/stream', (request, next): AsyncIterable<StreamChunk> => {
    const spec = providerLimits[request.provider]
    if (spec === undefined) return next()

    return (async function* (): AsyncIterable<StreamChunk> {
      let modelInfo: LlmResolvedModelInfo | undefined
      try {
        modelInfo = await ctx.llm.resolveModelInfo(request.provider, request.model, request.signal)
      } catch {
        // Let the downstream adapter report unknown model / missing adapter normally.
        modelInfo = undefined
      }

      if (modelInfo !== undefined) {
        const measured = await measureOutboundRequestBytes(ctx, request, spec, modelInfo)
        if (measured !== null && measured.totalBytes > spec.maxBytes) {
          const excess = measured.totalBytes - spec.maxBytes
          const neededOffload = minimumImagesToOffload(measured.retainedImageSavings, excess)
          const session = request.sessionId === undefined ? undefined : ctx.sessions.get(request.sessionId)
          const canOffloadSurface = session !== undefined
            && neededOffload > 0
            && countSurfaceRetainedImages(session, session.surface.nodes) > 0

          if (canOffloadSurface && session !== undefined) {
            const guard = offloadGuards.get(session) ?? {}
            const gen = session.surface.contentGeneration
            const key = request.purpose === 'compaction' ? 'compactionContentGeneration' : 'chatContentGeneration'
            if (guard[key] !== gen) {
              guard[key] = gen
              offloadGuards.set(session, guard)
              yield* failureStream(
                IMAGE_OFFLOAD_REQUIRED_CODE,
                `Request body (${measured.totalBytes} bytes) exceeds ${spec.maxBytes} bytes; offloading ${neededOffload} oldest image(s).`,
                neededOffload,
              )
              return
            }
          }

          yield* failureStream(
            VIVA_REQUEST_BODY_TOO_LARGE_CODE,
            formatVivaBodyLimitError(spec.maxRequestMb, measured.totalBytes, spec.maxBytes),
          )
          return
        }
      }

      for await (const chunk of next()) {
        if (
          chunk.type === 'finish'
          && chunk.reason.kind === 'error'
          && isHttpPayloadTooLargeError(chunk.reason.failure.message, chunk.reason.failure.status)
        ) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                ...chunk.reason.failure,
                message: tagVivaCustomHttp413(spec.maxRequestMb, chunk.reason.failure.message),
              },
            },
          }
          continue
        }
        yield chunk
      }
    })()
  })

  async function tryCompactionOnce(agent: Agent, signal: AbortSignal): Promise<boolean> {
    const compaction = ctx.get('compaction')
    if (compaction === undefined) return false
    const beforeReplace = agent.session.surface.replaceGeneration
    const fused = AbortSignal.any([signal, lifetime.signal])
    try {
      await compaction.compactIfNeeded(agent, 'context-overflow', fused)
    } catch {
      // `pruneSession` inside `compactIfNeeded` may have durably shrunk the surface before summarization failed.
    }
    return !fused.aborted && agent.session.surface.replaceGeneration > beforeReplace
  }

  async function handleRequestError(
    payload: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    const spec = providerLimits[payload.provider]
    if (spec === undefined) return next()
    if (payload.signal.aborted || lifetime.signal.aborted || ctx.fiber.uid === null) return undefined

    const { agent, turn, step, failure, signal } = payload

    // 1. Deterministic pre-send body limit exceeded after any available image offloads.
    if (failure.code === VIVA_REQUEST_BODY_TOO_LARGE_CODE) {
      const stepState = stateForStep(agent, turn, step)
      if (stepState.compactedOverflow) return undefined
      stepState.compactedOverflow = true
      if (await tryCompactionOnce(agent, signal)) return { kind: 'retry' }
      return undefined
    }

    // 2. Real upstream HTTP 413 when an intranet gateway cap is even tighter than `spec.maxBytes`.
    //    Image-offload budget (`maxHttp413Recoveries`) and one compaction opportunity (`compactedOverflow`)
    //    are tracked independently so unloading all images in 2 passes still permits 1 text compaction.
    if (isHttpPayloadTooLargeError(failure.message, failure.status)) {
      const stepState = stateForStep(agent, turn, step)
      const surfaceImages = countSurfaceRetainedImages(agent.session, agent.session.surface.nodes)
      if (surfaceImages > 0 && stepState.http413ImageOffloads < maxHttp413Recoveries) {
        stepState.http413ImageOffloads += 1
        const beforeContent = agent.session.surface.contentGeneration
        const toOffload = stepState.http413ImageOffloads >= maxHttp413Recoveries
          ? surfaceImages
          : Math.max(1, Math.ceil(surfaceImages / 2))
        const fused = AbortSignal.any([signal, lifetime.signal])
        if (offloadSurfaceViaSeam(ctx, agent.session, toOffload, fused)
          && agent.session.surface.contentGeneration > beforeContent
          && !fused.aborted) {
          return { kind: 'retry' }
        }
      }

      if (!stepState.compactedOverflow) {
        stepState.compactedOverflow = true
        if (await tryCompactionOnce(agent, signal)) return { kind: 'retry' }
      }
      return undefined
    }

    // 3. Guard deterministic size-overflow codes from spinning under `retryPolicy.mode === 'always'`
    //    when downstream recovery (`compaction-image-offload` / `compaction-basic`) made zero surface progress.
    if (failure.code === IMAGE_OFFLOAD_REQUIRED_CODE || failure.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
      const beforeContent = agent.session.surface.contentGeneration
      const beforeReplace = agent.session.surface.replaceGeneration
      const decision = await next()
      if (
        decision?.kind === 'retry'
        && agent.session.surface.contentGeneration <= beforeContent
        && agent.session.surface.replaceGeneration <= beforeReplace
      ) {
        return undefined
      }
      return decision
    }

    return next()
  }

  const disposeError = ctx.on('agent/request-error', (payload, next) => {
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    return track(handleRequestError(payload, next))
  }, { prepend: true })

  ctx.effect(() => async () => {
    disposeStream()
    disposeError()
    lifetime.abort(new Error('viva-host request-body-guard disposed'))
    await Promise.allSettled([...active])
  }, 'viva-host.requestBodyGuard')
}
