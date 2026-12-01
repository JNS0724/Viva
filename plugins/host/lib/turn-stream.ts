import { randomUUID } from 'node:crypto'
import type { HostStreamBlock, HostVivaStreamUpdate } from '../../../src/shared/dsh-host-protocol.ts'
import type { HostStreamGate } from './service.ts'

export type BlockLike = { readonly type: string, readonly text?: unknown }

export interface StreamableEventLike {
  readonly seq: number
  readonly type: string
  readonly surfaceOp?: unknown
  readonly data: {
    readonly turn?: number
    readonly step?: number
    readonly usage?: unknown
    readonly message?: { readonly content?: readonly BlockLike[] }
  }
}

export interface AssistantStreamFrameLike {
  readonly type: string
  readonly attemptId: unknown
  readonly turn: number
  readonly step: number
  readonly chunk?: {
    readonly type: string
    readonly index: number
    readonly text?: string
    readonly block?: BlockLike
  }
  readonly outcome?: {
    readonly kind: string
    readonly seq?: number
    readonly eventType?: string
  }
}

type AttemptState = {
  readonly key: string
  readonly attemptId: string
  readonly turn: number
  readonly step: number
  readonly open: boolean
  readonly closedIndices: Set<number>
  event?: {
    readonly seq: number
    readonly type: string
    readonly data: { readonly message?: { readonly content?: readonly BlockLike[] } }
  }
}

type NoticeRecord = {
  readonly key: string
  readonly text: string
  readonly after: number
  readonly requestId?: string
}

export function isVisibleBlock(block: BlockLike): block is { readonly type: 'text' | 'reasoning', readonly text: string } {
  return Boolean(block) && (block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string'
}

export function shownBlocks(content: readonly BlockLike[] | undefined): HostStreamBlock[] {
  return (content ?? []).filter(isVisibleBlock).map(block => ({ type: block.type, text: block.text }))
}

export function isFinalTextMessage(content: readonly BlockLike[] | undefined): boolean {
  const list = content ?? []
  return list.some(block => block.type === 'text' && typeof block.text === 'string' && Boolean(block.text.trim()))
    && !list.some(block => block.type === 'tool-call')
}

export function isReplacementEvent(event: object): boolean {
  return 'surfaceOp' in event
    && (event as { surfaceOp?: unknown }).surfaceOp !== undefined
    && (event as { surfaceOp?: unknown }).surfaceOp !== 'append'
}

export interface ActiveTurnStream {
  readonly operationKey: string
  readonly fromSeq: number
  announce(text: string, afterSeq: number, requestId?: string): boolean
  onAssistantStream(frame: AssistantStreamFrameLike): void
  onAssistantEvent(event: StreamableEventLike): { shown: boolean }
  reconcile(events: readonly StreamableEventLike[]): boolean
}

export interface SessionTurnStream {
  readonly instanceId: string
  beginTurn(fromSeq: number): ActiveTurnStream
  onOutOfTurnAssistantEvent(event: StreamableEventLike): void
}

/**
 * Single-channel stream state machine for one top-level DSH session:
 * - Evaluates the routing gate once at attempt `start` (latching visibility across mid-attempt next-step steering).
 * - Suppresses duplicate chunks after `block-end` per block index.
 * - Emits handover `announce` notices in chronological `seq` order.
 * - Reconciles the turn's committed `assistant/message` log before `session.prompt` resolves so missing or out-of-order
 *   attempts settle into exact message slots (`before` anchors) without ACP dual-channel coordination.
 */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value) && typeof value === 'object' && typeof (value as PromiseLike<unknown>).then === 'function'
}

export function createSessionTurnStream(options: {
  readonly sessionId: string
  readonly emit: (update: HostVivaStreamUpdate) => unknown
  readonly getGate: () => {
    gate: HostStreamGate
    isRevoked?: (sessionId: string) => boolean
    onFinalTextShown?: (sessionId: string) => void
  }
}): SessionTurnStream {
  const instanceId = randomUUID()
  let promptSeq = 0
  let attemptSeq = 0

  return {
    instanceId,
    onOutOfTurnAssistantEvent(event) {
      if (isReplacementEvent(event) || event.type !== 'assistant/message') return
      const { gate, onFinalTextShown } = options.getGate()
      if (gate(options.sessionId, event.data.step ?? 0) && isFinalTextMessage(event.data.message?.content)) {
        onFinalTextShown?.(options.sessionId)
      }
    },
    beginTurn(fromSeq: number): ActiveTurnStream {
      const operationKey = `${instanceId}:${++promptSeq}`
      const openedKeys = new Set<string>()
      const keysBySeq = new Map<number, string>()
      const shownSeqs = new Set<number>()
      const settledByKey = new Map<string, readonly HostStreamBlock[]>()
      let notices: NoticeRecord[] = []
      let activeAttempt: AttemptState | undefined
      let turnRevoked = false
      const checkRevoked = (): boolean => {
        if (!turnRevoked && options.getGate().isRevoked?.(options.sessionId)) {
          turnRevoked = true
        }
        return turnRevoked
      }

      const emitWithReceipt = (update: HostVivaStreamUpdate, onAccepted: () => void): boolean => {
        const res = options.emit(update)
        if (res === false) return false
        if (isPromiseLike(res)) {
          void Promise.resolve(res).then(ok => {
            if (ok !== false) onAccepted()
          })
          return true
        }
        onAccepted()
        return true
      }

      const emitSettle = (
        key: string,
        blocks: readonly HostStreamBlock[],
        before?: { readonly text?: string, readonly reasoning?: string },
      ): boolean => emitWithReceipt(
        {
          sessionUpdate: 'viva_stream',
          key,
          kind: 'settle',
          blocks,
          ...(before && (before.text || before.reasoning) ? { before: { ...before } } : {}),
        },
        () => {
          settledByKey.set(key, blocks)
        },
      )

      return {
        operationKey,
        fromSeq,
        announce(text, afterSeq, requestId) {
          const trimmed = text.trim()
          if (!trimmed) return false
          const notice: NoticeRecord = {
            key: `${operationKey}:notice:${notices.length + 1}`,
            text: trimmed,
            after: afterSeq,
            ...(requestId ? { requestId } : {}),
          }
          const blocks: readonly HostStreamBlock[] = [{ type: 'text', text: notice.text }]
          const started = emitWithReceipt(
            { sessionUpdate: 'viva_stream', key: notice.key, kind: 'start' },
            () => { openedKeys.add(notice.key) },
          )
          if (!started) return false
          if (!emitSettle(notice.key, blocks)) return false
          notices = [...notices, notice]
          return true
        },
        onAssistantStream(frame) {
          if (frame.type === 'start') {
            const { gate } = options.getGate()
            const key = `${operationKey}:${++attemptSeq}:${String(frame.attemptId)}`
            activeAttempt = {
              key,
              attemptId: String(frame.attemptId),
              turn: frame.turn,
              step: frame.step,
              open: gate(options.sessionId, frame.step),
              closedIndices: new Set(),
            }
            emitWithReceipt(
              { sessionUpdate: 'viva_stream', key, kind: 'start' },
              () => { openedKeys.add(key) },
            )
            return
          }
          if (!activeAttempt || activeAttempt.attemptId !== String(frame.attemptId)) return
          if (frame.type === 'chunk' && activeAttempt.open && !checkRevoked() && frame.chunk) {
            const chunk = frame.chunk
            if (!Number.isSafeInteger(chunk.index) || chunk.index < 0) return
            if (activeAttempt.closedIndices.has(chunk.index)) return
            if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && typeof chunk.text === 'string') {
              options.emit({
                sessionUpdate: 'viva_stream',
                key: activeAttempt.key,
                kind: 'delta',
                index: chunk.index,
                blockType: chunk.type === 'text-delta' ? 'text' : 'reasoning',
                text: chunk.text,
              })
            } else if (chunk.type === 'block-end' && chunk.block && isVisibleBlock(chunk.block)) {
              activeAttempt.closedIndices.add(chunk.index)
              options.emit({
                sessionUpdate: 'viva_stream',
                key: activeAttempt.key,
                kind: 'block',
                index: chunk.index,
                blockType: chunk.block.type,
                text: chunk.block.text,
              })
            }
            return
          }
          if (frame.type === 'end') {
            const endedAttempt = activeAttempt
            activeAttempt = undefined
            const event = endedAttempt.event
            const revoked = checkRevoked()
            const committed = endedAttempt.open
              && !revoked
              && frame.outcome?.kind === 'committed'
              && event?.seq === frame.outcome.seq
              && event?.type === frame.outcome.eventType
            const blocks = committed && event?.type === 'assistant/message'
              ? shownBlocks(event.data.message?.content)
              : []
            emitSettle(endedAttempt.key, blocks)
          }
        },
        onAssistantEvent(event) {
          if (isReplacementEvent(event) || (event.type !== 'assistant/attempt' && event.type !== 'assistant/message')) {
            return { shown: false }
          }
          const ofAttempt = activeAttempt
            && event.data.turn === activeAttempt.turn
            && event.data.step === activeAttempt.step
            ? activeAttempt
            : null
          if (ofAttempt) {
            ofAttempt.event = { seq: Number(event.seq), type: event.type, data: event.data }
          }
          if (event.type !== 'assistant/message') return { shown: false }
          const { gate, onFinalTextShown } = options.getGate()
          if (checkRevoked()) return { shown: false }
          let shown = false
          if (!ofAttempt) {
            if (gate(options.sessionId, event.data.step ?? 0)) {
              shownSeqs.add(Number(event.seq))
              shown = true
            }
          } else {
            keysBySeq.set(Number(event.seq), ofAttempt.key)
            if (ofAttempt.open) {
              shownSeqs.add(Number(event.seq))
              shown = true
            }
          }
          if (shown && isFinalTextMessage(event.data.message?.content)) {
            onFinalTextShown?.(options.sessionId)
          }
          return { shown }
        },
        reconcile(events) {
          if (activeAttempt) {
            const danglingKey = activeAttempt.key
            activeAttempt = undefined
            emitSettle(danglingKey, [])
          }
          const revoked = checkRevoked()
          const answers = events.filter(
            event => Number(event.seq) >= fromSeq && event.type === 'assistant/message' && !isReplacementEvent(event),
          )
          const committed = [
            ...answers.map((event, index) => {
              const seq = Number(event.seq)
              return {
                at: seq,
                kind: 0,
                index,
                key: keysBySeq.get(seq) ?? `${operationKey}:committed:${seq}`,
                blocks: !revoked && shownSeqs.has(seq) ? shownBlocks(event.data.message?.content) : [],
              }
            }),
            ...notices.map((notice, index) => ({
              at: notice.after,
              kind: 1,
              index,
              key: notice.key,
              blocks: revoked ? [] : [{ type: 'text' as const, text: notice.text }],
            })),
          ].sort((a, b) => a.at - b.at || a.kind - b.kind || a.index - b.index)

          const committedKeys = new Set(committed.map(entry => entry.key))
          let recovered = false
          for (const key of openedKeys) {
            if (committedKeys.has(key)) continue
            const prev = settledByKey.get(key)
            if (prev === undefined || prev.length > 0) {
              emitSettle(key, [])
              recovered = true
            }
          }

          const before: { text?: string, reasoning?: string } = {}
          for (const entry of [...committed].reverse()) {
            if (JSON.stringify(settledByKey.get(entry.key)) !== JSON.stringify(entry.blocks)) {
              emitSettle(entry.key, entry.blocks, before)
              recovered = true
            }
            for (const block of entry.blocks) {
              if (block.text) before[block.type] = entry.key
            }
          }
          const lastText = committed.findLast(entry => entry.blocks.some(block => block.type === 'text' && Boolean(block.text)))
          if (recovered && lastText) {
            emitSettle(lastText.key, lastText.blocks)
          }

          if (revoked) return false
          const lastAnswer = answers.at(-1)
          const lastNotice = notices.at(-1)
          if (lastNotice && lastNotice.after >= Number(lastAnswer?.seq ?? -1)) return true
          return Boolean(lastAnswer && shownSeqs.has(Number(lastAnswer.seq)) && isFinalTextMessage(lastAnswer.data.message?.content))
        },
      }
    },
  }
}
