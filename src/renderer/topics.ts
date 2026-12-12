import { t } from '../shared/i18n/translate.ts'
/** Directory changes can link segments. A context reset leaves older segments available for reading. */
import { splitFiles } from '../shared/attachments.ts'

export const initialTopic = Object.freeze({ parentId: null, startedAt: null, menu: false })
/** From this share of the context on, the label by the input warns that context is nearly full. */
export const NEAR_FULL = 0.8

/** The earlier segments the conversation on screen goes on from. */
export function rememberedIds(segments: ReadonlyArray<{ id: string, parentId?: string | null }>, parentId: string | null): Set<string> {
  const byId = new Map(segments.map((segment) => [segment.id, segment]))
  const ids = new Set<string>()
  for (let id = parentId; id && byId.has(id) && !ids.has(id); id = byId.get(id)?.parentId ?? null) ids.add(id)
  return ids
}

/** Earlier segments that read as one topic: whether the assistant has them in mind, when it began, how many messages. */
type TopicBlock = { remembered: boolean, segments: readonly Segment[], at: number | null, count: number }

/** The earlier segments as topics, in order: a topic goes on while each segment continues the one before it. */
export function topicBlocks(segments: readonly Segment[], parentId: string | null): TopicBlock[] {
  const remembered = rememberedIds(segments, parentId)
  const blocks: TopicBlock[] = []
  segments.forEach((segment, i) => {
    const keep = remembered.has(segment.id)
    const last = blocks.at(-1)
    const continues = i > 0 && segment.parentId === segments[i - 1].id
    if (last && continues && last.remembered === keep) {
      // These arrays were created in this call: append instead of copying the entire history per segment.
      ;(last.segments as Segment[]).push(segment)
      last.count += segment.messages.length
    } else {
      blocks.push({ remembered: keep, segments: [segment], at: segment.messages[0]?.at ?? segment.createdAt ?? null, count: segment.messages.length })
    }
  })
  return blocks
}

/** Separate a fresh context from the read-only history above it. */
export function topicStart(state: State) {
  return state.earlier.segments.length && !state.topic.parentId ? { at: state.topic.startedAt } : null
}

const TITLE_CHARS = 40

/** A topic's name where it is folded or listed (view/earlier.ts, 回顾): its first question, on one line, without the files named after it. */
export function topicTitle(messages: ReadonlyArray<{ role: string, text: string }>): string {
  const first = messages.find((message) => message.role === 'user')
  const line = splitFiles(first?.text ?? '').text.replace(/\s+/g, ' ').trim()
  if (!line) return first ? t("topic.attachment.only") : t("topic.no.question")
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS)}…` : line
}

/** Fewer letters than this, without spaces and punctuation, and a title does not say what a topic is about. */
const HINT_MIN_CHARS = 6
/** A first question that is only a greeting names no topic, however it is spelled. */
const GREETING = /^(?:你好|您好|哈喽|嗨|在吗|在不在|hi|hello|hey)$/i

/**
 * The topic's title where it tells the user which conversation something goes to (view/island-input.ts), or null
 * when it would not: a greeting, a few words, or the placeholder for a topic with no question (in parentheses).
 */
export function topicHint(title: string): string | null {
  const shown = title.trim()
  if (/^[(（]/.test(shown)) return null
  const letters = shown.replace(/[\s\p{P}\p{S}]/gu, '')
  if ([...letters].length < HINT_MIN_CHARS || GREETING.test(letters)) return null
  return shown
}

/** How many turns: the user's questions. */
export const turnsOf = (messages: ReadonlyArray<{ role: string }>) => messages.filter((message) => message.role === 'user').length

/** The share of the context used, 0–1, once the agent has said. */
export const contextShare = (usage: { used: number, size: number } | null | undefined): number | null => (usage?.size ? Math.min(1, usage.used / usage.size) : null)
