import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/renderer/state.ts'
import { createContextActions } from '../src/renderer/context-actions.ts'

test('context operations serialize and preserve the original conversation until clear commits', async () => {
  let state: State = { ...initialState, conversationId: 'old', usage: { used: 80, size: 100 },
    messages: [{ id: 'm', role: 'user', text: 'keep' }] }
  let calls = 0
  const actions = createContextActions({
    getState: () => state, dispatch: action => { state = reduce(state, action) },
    toast: () => {}, focus: () => {}, jump: () => {},
    api: {
      compactContext: async () => true,
      newSession: async () => {
        if (++calls === 1) throw Error('create failed')
        return { mode: 'live', model: 'local', cwd: '/', conversationId: 'fresh', sessionId: 'fresh' }
      },
    },
  })
  const pending = actions.clearContext()
  assert.equal(state.messages.length, 1)
  await Promise.all([pending, actions.clearContext()])
  assert.equal(calls, 1)
  assert.equal(state.conversationId, 'old')
  assert.equal(state.switching, false)
  state = reduce(state, { type: 'topic_menu', open: true })
  const compact = actions.compactContext()
  assert.equal(state.compacting, true)
  assert.equal(state.topic.menu, false)
  await compact
  assert.equal(state.compacting, false)
  assert.equal(state.messages.length, 1)
  assert.equal(state.usage, null)
  await actions.clearContext()
  assert.equal(state.conversationId, 'fresh')
  assert.equal(state.messages.length, 0)
})

test('context menu stays readable during a reply and failed compaction preserves usage', async () => {
  const usage = { used: 8000, size: 10000 }
  let state: State = { ...reduce(initialState, { type: 'topic_menu', open: true }), phase: 'working', usage }
  let attempts = 0
  const actions = createContextActions({
    getState: () => state, dispatch: action => { state = reduce(state, action) },
    toast: () => {}, focus: () => {}, jump: () => {},
    api: {
      compactContext: async () => { attempts++; throw Error('unavailable') },
      newSession: () => assert.fail(),
    },
  })
  await actions.compactContext()
  assert.equal(attempts, 0)
  assert.equal(state.topic.menu, true)
  state = { ...state, phase: initialState.phase }
  await actions.compactContext()
  assert.equal(attempts, 1)
  assert.equal(state.topic.menu, false)
  assert.equal(state.switching, false)
  assert.equal(state.compacting, false)
  assert.deepEqual(state.usage, usage)
})
