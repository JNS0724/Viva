import fs from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { isImageAdmissionError, type ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'

type ModelSelection = NonNullable<ReturnType<Agent['model']['current']>>
import {
  HOST_RPC_INTERNAL_ERROR,
  HOST_RPC_INVALID_PARAMS,
  HostRpcError,
  type HostPromptBlock,
  type HostToolContentBlock,
} from '../../../src/shared/dsh-host-protocol.ts'

const IMAGE_MEDIA_TYPES: readonly ImageMediaType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function asImageMediaType(value: string): ImageMediaType | undefined {
  return IMAGE_MEDIA_TYPES.includes(value as ImageMediaType) ? (value as ImageMediaType) : undefined
}

async function resolveImageBytes(block: Extract<HostPromptBlock, { type: 'image' }>): Promise<{ data: Uint8Array, mediaType: ImageMediaType }> {
  const mediaType = asImageMediaType(block.mimeType)
  if (!mediaType) {
    throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'image mimeType must be image/png, image/jpeg, image/webp, or image/gif')
  }
  if (typeof block.path === 'string' && block.path.length > 0) {
    try {
      const bytes = await fs.readFile(block.path)
      return { data: bytes, mediaType }
    } catch (error) {
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'unable to read prompt image file', undefined, { cause: error })
    }
  }
  if (typeof block.data === 'string') {
    if (!CANONICAL_BASE64.test(block.data)) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'image data must be canonical base64')
    }
    const decoded = Buffer.from(block.data, 'base64')
    if (decoded.toString('base64') !== block.data) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'image data must be canonical base64')
    }
    return { data: decoded, mediaType }
  }
  throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'image block requires path or base64 data')
}

async function assertImageRoute(ctx: Context, route: ModelSelection | undefined, signal: AbortSignal): Promise<void> {
  const provider = route?.provider
  const model = route?.model
  const llm = ctx.get('llm')
  if (!provider || !model || !llm) {
    throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'the current model route could not be resolved for image input')
  }
  let info: Awaited<ReturnType<typeof llm.resolveModelInfo>>
  try {
    info = await llm.resolveModelInfo(provider, model, signal)
  } catch (error) {
    throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'the current model route could not be verified for image input', undefined, { cause: error })
  }
  if (!info.inputModalities?.includes('image')) {
    throw new HostRpcError(HOST_RPC_INVALID_PARAMS, `model "${model}" does not declare image input`)
  }
}

export async function supportsImagePrompts(ctx: Context, provider: string | undefined, model: string | undefined): Promise<boolean> {
  const attachments = ctx.get('attachments')
  const llm = ctx.get('llm')
  if (!attachments || !llm || !provider || !model) return false
  if (!attachments.imageLimits.mediaTypes.some(mediaType => IMAGE_MEDIA_TYPES.includes(mediaType))) return false
  try {
    const info = await llm.resolveModelInfo(provider as Parameters<typeof llm.resolveModelInfo>[0], model as Parameters<typeof llm.resolveModelInfo>[1])
    return info.inputModalities?.includes('image') === true
  } catch {
    return false
  }
}

export async function admitPromptBlocks(
  ctx: Context,
  route: ModelSelection | undefined,
  blocks: readonly HostPromptBlock[],
  imageEnabled: boolean,
  signal: AbortSignal,
): Promise<UserMessage['content']> {
  const rawImages: Array<Extract<HostPromptBlock, { type: 'image' }>> = []
  for (const block of blocks) {
    if (block.type === 'text') continue
    if (block.type === 'image') {
      if (!imageEnabled) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'inline image prompts were not advertised by this connection')
      }
      rawImages.push(block)
      continue
    }
    throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'unsupported prompt content block')
  }

  let refs: readonly import('@deepseek-ai/dsh-attachment').ImageAttachmentRef[] = []
  if (rawImages.length > 0) {
    const attachments = ctx.get('attachments')
    if (!attachments) {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'no attachment store is mounted')
    }
    const decoded = await Promise.all(rawImages.map(resolveImageBytes))
    signal.throwIfAborted()
    await assertImageRoute(ctx, route, signal)
    signal.throwIfAborted()
    try {
      refs = await attachments.saveImages(decoded)
    } catch (error) {
      if (isImageAdmissionError(error)) {
        throw new HostRpcError(HOST_RPC_INVALID_PARAMS, error.message, undefined, { cause: error })
      }
      throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'unable to persist the prompt image batch', undefined, { cause: error })
    }
    signal.throwIfAborted()
  }

  const content: Array<UserMessage['content'][number]> = []
  let pendingText = ''
  let imageIndex = 0
  const flushText = () => {
    if (!pendingText) return
    content.push({ type: 'text', text: pendingText })
    pendingText = ''
  }
  for (const block of blocks) {
    if (block.type === 'text') {
      pendingText += block.text
    } else if (block.type === 'image') {
      flushText()
      const ref = refs[imageIndex++]
      if (ref) content.push({ type: 'image', attachment: ref })
    }
  }
  flushText()

  if (!content.some(part => part.type === 'image' || (part.type === 'text' && part.text.trim().length > 0))) {
    throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'empty prompt')
  }
  return content
}

const MAX_TOOL_RESULT_WIRE_CHARS = 256_000
const TOOL_RESULT_HEAD_CHARS = 192_000
const TOOL_RESULT_TAIL_CHARS = 64_000
const MAX_TOOL_IMAGE_WIRE_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_TOOL_UPDATE_WIRE_BYTES = 8 * 1024 * 1024

function truncateToolTextForWire(text: string): string {
  if (text.length <= MAX_TOOL_RESULT_WIRE_CHARS) return text
  let headEnd = TOOL_RESULT_HEAD_CHARS
  const headLast = text.charCodeAt(headEnd - 1)
  if (headLast >= 0xd800 && headLast <= 0xdbff) headEnd -= 1
  let tailStart = text.length - TOOL_RESULT_TAIL_CHARS
  const tailFirst = text.charCodeAt(tailStart)
  if (tailFirst >= 0xdc00 && tailFirst <= 0xdfff) tailStart += 1
  const omitted = tailStart - headEnd
  return `${text.slice(0, headEnd)}\n… [${omitted} chars truncated for live wire] …\n${text.slice(tailStart)}`
}

export async function toolContentBlockToWire(
  ctx: Context,
  block: ContentBlock | { readonly type: string, readonly text?: string, readonly attachment?: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef },
): Promise<HostToolContentBlock | undefined> {
  if (block.type === 'text') {
    const text = typeof block.text === 'string' ? block.text : ''
    return text.length === 0 ? undefined : { type: 'text', text: truncateToolTextForWire(text) }
  }
  if (block.type !== 'image' || !('attachment' in block) || !block.attachment) return undefined
  const attachments = ctx.get('attachments')
  if (!attachments) {
    throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'cannot deliver image: no attachment store is mounted')
  }
  try {
    const stored = await attachments.readImage(block.attachment)
    if (stored.data.byteLength > MAX_TOOL_IMAGE_WIRE_BYTES) {
      return { type: 'text', text: `[image omitted: ${stored.data.byteLength} bytes exceeds live wire limit]` }
    }
    return {
      type: 'image',
      data: Buffer.from(stored.data).toString('base64'),
      mimeType: stored.ref.mediaType,
    }
  } catch (error) {
    throw new HostRpcError(HOST_RPC_INTERNAL_ERROR, 'cannot deliver image: the attachment is unavailable or corrupt', undefined, { cause: error })
  }
}

/**
 * Projects a tool's content blocks onto a bounded `tool_call_update` payload so neither multi-image
 * aggregates nor corrupt/missing attachment reads prevent the tool's completion status from settling.
 */
export async function projectToolResultContent(
  ctx: Context,
  blocks: ReadonlyArray<ContentBlock | { readonly type: string, readonly text?: string, readonly attachment?: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef }>,
  maxTotalWireBytes = DEFAULT_MAX_TOOL_UPDATE_WIRE_BYTES,
): Promise<Array<{ type: 'content', content: HostToolContentBlock }>> {
  const projected: Array<{ type: 'content', content: HostToolContentBlock }> = []
  let usedBytes = 0
  let omittedBlocks = 0

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    let converted: HostToolContentBlock | undefined
    try {
      converted = await toolContentBlockToWire(ctx, block)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      converted = { type: 'text', text: `[tool attachment unavailable: ${reason.slice(0, 160)}]` }
    }
    if (!converted) continue
    const wrapped = { type: 'content' as const, content: converted }
    const itemBytes = Buffer.byteLength(JSON.stringify(wrapped), 'utf8') + 2
    if (usedBytes + itemBytes > maxTotalWireBytes) {
      omittedBlocks += blocks.length - i
      break
    }
    projected.push(wrapped)
    usedBytes += itemBytes
  }

  if (omittedBlocks > 0) {
    const notice = {
      type: 'content' as const,
      content: { type: 'text' as const, text: `… [${omittedBlocks} tool content block(s) omitted for live wire budget] …` },
    }
    const noticeBytes = Buffer.byteLength(JSON.stringify(notice), 'utf8') + 2
    if (usedBytes + noticeBytes <= maxTotalWireBytes) {
      projected.push(notice)
    }
  }

  return projected
}
