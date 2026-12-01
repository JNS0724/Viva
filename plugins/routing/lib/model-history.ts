import type { Session } from '@deepseek-ai/dsh-session'
import { withoutHeaders } from '../../../src/shared/request-routing/header.ts'
import { classifyMainUserMessage } from '../../../src/shared/request-routing/message-kind.ts'
import type { FastTurn } from './fast-lane.ts'

/** Model inputs use the current surface. Append history may retain retired material for UI/audit. */
export function routingModelHistory(session: Pick<Session, 'deriveMessages' | 'surface'>) {
  const generation = session.surface.contentGeneration
  const messages = session.deriveMessages()
  const text = (content: typeof messages[number]['content']) => content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
  const recent: FastTurn[] = messages.flatMap((message): FastTurn[] => {
    if (message.role === 'assistant') return [{ role: 'assistant' as const, text: withoutHeaders(text(message.content)) }]
    if (message.role !== 'user') return []
    const raw = text(message.content)
    return classifyMainUserMessage(message.source, raw) !== 'other'
      ? [{ role: 'user' as const, text: withoutHeaders(raw) }]
      : []
  }).filter(turn => turn.text.trim())
  const userTexts = messages.flatMap(message => {
    if (message.role !== 'user') return []
    const raw = text(message.content)
    return classifyMainUserMessage(message.source, raw) !== 'other' ? [raw] : []
  })
  return { recent, userTexts, current: () => session.surface.contentGeneration === generation }
}
