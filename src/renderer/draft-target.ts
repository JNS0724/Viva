import { topicTitle } from './topics.ts'
export function draftTarget(state: State) {
  const identity = `topic:${state.info.topicId ?? state.conversationId ?? state.info.conversationId ?? state.info.sessionId ?? 'startup'}`
  return { key: identity, label: topicTitle(state.messages) }
}
