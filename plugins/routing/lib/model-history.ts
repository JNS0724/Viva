import type { Session } from '@deepseek-ai/dsh-session'
import { classifyMainUserMessage } from '../../../src/shared/request-routing/message-kind.ts'

/** Model inputs use the current surface. Append history may retain retired material for UI/audit. */
export function routingModelHistory(session: Pick<Session, 'deriveMessages' | 'surface'>) {
  const generation = session.surface.contentGeneration
  const messages = session.deriveMessages()
  const text = (content: typeof messages[number]['content']) => content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
  const userTexts = messages.flatMap(message => {
    if (message.role !== 'user') return []
    const raw = text(message.content)
    return classifyMainUserMessage(message.source, raw) !== 'other' ? [raw] : []
  })
  return { userTexts, current: () => session.surface.contentGeneration === generation }
}
