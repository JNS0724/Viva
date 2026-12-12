import { isConversationEvent } from '../src/shared/conversation-context.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/renderer/state.ts'
import { createContextActions } from '../src/renderer/context-actions.ts'
import { showsHome } from '../src/renderer/view/render.ts'

test('late foreground events are excluded while background task events remain usable', () => {
  for (const type of ['update', 'turn_started', 'turn_end', 'config', 'question', 'question_closed', 'schedule_propose', 'waits', 'report_delivered']) {
    assert.equal(isConversationEvent({ type }), true, type)
  }
  assert.equal(isConversationEvent({ type: 'permission' }), true)
  assert.equal(isConversationEvent({ type: 'permission', taskId: 'background' }), false)
  assert.equal(isConversationEvent({ type: 'error', context: { conversationId: 'c', sessionId: 's' } }), true)
  for (const type of ['task_update', 'task_end', 'task_question', 'error']) assert.equal(isConversationEvent({ type }), false, type)
})

test('reload preserves the recovery action after the stopped receipt is saved, including on a new-topic shortcut', async () => {
  const context = { conversationId: 'topic', sessionId: 'retired' }
  const state = reduce(initialState, { type: 'initialization_snapshot', snapshot: {
    context, info: { ...initialState.info, ...context }, stopUnconfirmed: true,
    cutoverCursor: 7, streamGeneration: 'generation', history: null, replay: [],
  } })
  assert.equal(state.stopUnconfirmed, true)
  assert.equal(showsHome(state), false)
  await createContextActions({ getState: () => state, dispatch: () => assert.fail(), api: { newSession: assert.fail, compactContext: assert.fail }, focus: assert.fail, jump: assert.fail, toast: assert.fail }).clearContext()
  assert.equal(reduce(state, { type: 'ready', info: state.info }).stopUnconfirmed, true)
  assert.equal(reduce(state, { type: 'ready', info: { ...state.info, sessionId: 'new' } }).stopUnconfirmed, false)
})
