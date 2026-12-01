import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createSessionTurnStream, type StreamableEventLike } from '../plugins/host/lib/turn-stream.ts'
import { initialState, reduce } from '../src/renderer/state.ts'
import type { ConversationUpdate } from '../src/renderer/conversation-types.ts'
import { decodeUpdate } from '../src/renderer/agent-event-decoder.ts'
import { historyMessages } from '../src/renderer/selectors.ts'
import { openIndependentHistory as openHistoryDb } from './fixtures/independent-history.ts'
import { createTaskRegistry } from '../src/backend/task-registry.ts'

test('the committed session recovers a final answer missing from live stream frames without duplicating earlier messages', () => {
  const events: StreamableEventLike[] = []
  let seq = 0
  const updates: ConversationUpdate[] = []
  const sessionStream = createSessionTurnStream({
    sessionId: 'session',
    emit: raw => {
      const decoded = decodeUpdate(raw)
      if (decoded) updates.push(decoded)
    },
    getGate: () => ({ gate: () => true }),
  })
  const turn = sessionStream.beginTurn(0)

  const commit = (content: Array<{ type: string, text?: string }>, step: number): StreamableEventLike => {
    const event: StreamableEventLike = { seq: seq++, type: 'assistant/message', data: { turn: 1, step, message: { content } } }
    events.push(event)
    turn.onAssistantEvent(event)
    return event
  }

  turn.onAssistantStream({ type: 'start', attemptId: 'intro', turn: 1, step: 1 })
  const intro = commit([{ type: 'text', text: 'I will inspect the repository.' }, { type: 'tool-call', text: 'private-tool-input' }], 1)
  turn.onAssistantStream({ type: 'end', attemptId: 'intro', turn: 1, step: 1, outcome: { kind: 'committed', eventType: intro.type, seq: intro.seq } })

  // Step 2 commits durably without any live stream frames:
  commit([{ type: 'reasoning', text: 'Checked all modules.' }, { type: 'text', text: 'The complete final analysis.' }], 2)
  const finalReply = turn.reconcile(events)

  let state = reduce(initialState, { type: 'user_prompt', text: 'Analyze the repository', at: 1 })
  for (const update of updates) state = reduce(state, { type: 'acp_update', update, at: 2 })
  state = reduce(state, { type: 'turn_end', stopReason: 'end_turn', finalReply, at: 3 })
  assert.equal(finalReply, true)
  assert.deepEqual(state.messages.map(message => message.text), ['Analyze the repository', 'I will inspect the repository.', 'The complete final analysis.'])
  assert.doesNotMatch(JSON.stringify(updates), /private-tool-input/)

  const next = sessionStream.beginTurn(seq)
  assert.equal(next.reconcile(events), false, 'a new operation cannot borrow the previous answer')
})

test('recovering earlier and middle messages preserves final order, saved identities, stars, report anchors and task previews', () => {
  const updates: ConversationUpdate[] = []
  const events: StreamableEventLike[] = []
  const sessionStream = createSessionTurnStream({
    sessionId: 'session',
    emit: raw => {
      if (raw.kind === 'start') return
      const decoded = decodeUpdate(raw)
      if (decoded) updates.push(decoded)
    },
    getGate: () => ({ gate: () => true }),
  })
  const turn = sessionStream.beginTurn(0)

  // Step 1 and 2 commit without live stream frames, while Step 3 streams and settles live:
  const evIntro: StreamableEventLike = { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Earlier explanation.' }] } } }
  const evMiddle: StreamableEventLike = { seq: 1, type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Middle explanation.' }] } } }
  const evFinal: StreamableEventLike = { seq: 2, type: 'assistant/message', data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'Final result.' }] } } }
  events.push(evIntro, evMiddle)
  turn.onAssistantEvent(evIntro)
  turn.onAssistantEvent(evMiddle)

  turn.onAssistantStream({ type: 'start', attemptId: 'final', turn: 1, step: 3 })
  events.push(evFinal)
  turn.onAssistantEvent(evFinal)
  turn.onAssistantStream({ type: 'end', attemptId: 'final', turn: 1, step: 3, outcome: { kind: 'committed', seq: 2, eventType: 'assistant/message' } })

  let state = reduce(
    reduce(initialState, { type: 'ready', info: { mode: 'live', sessionId: 'session', model: 'test', cwd: '/test', reason: '' } }),
    { type: 'user_prompt', text: 'Question', at: 1 },
  )
  const initialFinalUpdate = updates.shift()!
  state = reduce(state, { type: 'acp_update', update: initialFinalUpdate, at: 2 })
  state = reduce(state, { type: 'report_delivered', conversationId: null, sessionId: state.info.sessionId ?? null, reportId: 'report', text: 'Task output', at: 3 })

  const sqlite = new DatabaseSync(':memory:')
  const history = openHistoryDb({ db: sqlite })
  try {
    const conversation = history.create({ sessionId: 'session' })
    history.save(conversation, historyMessages(state, { keys: true }))
    history.addRecord({ conversationId: conversation.id, reportId: 'report', text: 'Task output', at: 3 })
    history.setStar(conversation.id, 1, true)
    const originalId = sqlite.prepare('SELECT id FROM messages WHERE conversation_id = ? AND seq = 1').get(conversation.id)!.id
    state = reduce(state, { type: 'user_steer', text: 'Additional instruction' })
    history.save(conversation, historyMessages(state, { keys: true }))
    const registry = createTaskRegistry()
    registry.put({ id: 'task', title: 'Analysis' })
    registry.receive({ type: 'task_update', taskId: 'task', update: initialFinalUpdate })

    const finalReply = turn.reconcile(events)
    for (const update of updates) {
      state = reduce(state, { type: 'acp_update', update, at: 4 })
      registry.receive({ type: 'task_update', taskId: 'task', update })
    }
    assert.deepEqual(state.messages.map(message => message.text), ['Question', 'Earlier explanation.', 'Middle explanation.', 'Final result.', 'Additional instruction'])
    assert.equal(state.records[0]!.after, 4)
    assert.equal(registry.snapshotOf('task')?.resultPreview, 'Final result.')
    state = reduce(state, { type: 'turn_end', stopReason: 'end_turn', finalReply, at: 5 })
    history.save(conversation, historyMessages(state, { keys: true }))
    assert.deepEqual(history.get(conversation.id)!.messages.map(message => message.text), state.messages.map(message => message.text))
    assert.equal(history.get(conversation.id)!.records[0]!.after, 4)
    assert.equal(sqlite.prepare('SELECT id FROM messages WHERE conversation_id = ? AND seq = 3').get(conversation.id)!.id, originalId)
    assert.equal(sqlite.prepare('SELECT seq FROM stars WHERE conversation_id = ?').get(conversation.id)!.seq, 3)
  } finally {
    sqlite.close()
  }
})

test('committed identities distinguish recovered text with the same prefix or identical text and move side-task anchors', () => {
  for (const explanation of ['Result analysis', 'Result']) {
    const sqlite = new DatabaseSync(':memory:')
    const history = openHistoryDb({ db: sqlite })
    try {
      const conversation = history.create({ sessionId: 'session' })
      const question = { role: 'user', text: 'Question' }
      const final = { role: 'assistant', text: 'Result', key: 'final' }
      history.save(conversation, [question, final])
      history.setStar(conversation.id, 1, true)
      history.addRecord({ conversationId: conversation.id, reportId: 'report', text: 'Task output', at: 1 })
      const side = history.create({ sessionId: 'side' })
      history.save(side, [question])
      history.fold(side.id, { into: conversation.id, at: 2, kind: 'side' })
      const id = sqlite.prepare('SELECT id FROM messages WHERE conversation_id = ? AND seq = 1').get(conversation.id)!.id
      history.save(conversation, [question, { role: 'assistant', text: explanation, key: 'intro' }, final])
      const stored = history.get(conversation.id)!
      assert.deepEqual(stored.messages.map(message => message.text), ['Question', explanation, 'Result'])
      assert.equal(stored.messages[2]!.key, 'final')
      assert.equal(stored.records[0]!.after, 3)
      assert.equal(history.sideTaskHost(side.id)!.at, 3)
      assert.equal(sqlite.prepare('SELECT id FROM messages WHERE conversation_id = ? AND seq = 2').get(conversation.id)!.id, id)
      assert.equal(sqlite.prepare('SELECT seq FROM stars WHERE conversation_id = ?').get(conversation.id)!.seq, 2)
      const restored = reduce(initialState, { type: 'history_loaded', conversationId: conversation.id, messages: stored.messages, savedAt: 2 })
      assert.equal(restored.messages[2]!.streamKey, 'final')
      const rewound = reduce(initialState, { type: 'rewound', conversation: { id: conversation.id, messages: stored.messages }, info: restored.info, folds: [] })
      assert.equal(rewound.messages[2]!.streamKey, 'final')
      history.save(conversation, [question, { role: 'assistant', text: explanation, key: 'intro' },
        { ...final, text: 'Canonical correction' }])
      assert.equal(sqlite.prepare('SELECT id FROM messages WHERE conversation_id = ? AND seq = 2').get(conversation.id)!.id, id)
      assert.equal(sqlite.prepare('SELECT seq FROM stars WHERE conversation_id = ?').get(conversation.id)!.seq, 2)
    } finally {
      sqlite.close()
    }
  }
})

test('legacy history without committed identities opens and retains its existing messages', () => {
  const sqlite = new DatabaseSync(':memory:')
  try {
    const original = openHistoryDb({ db: sqlite })
    const conversation = original.create({ sessionId: 'legacy' })
    original.save(conversation, [{ role: 'user', text: 'Legacy question' }])
    sqlite.exec('DROP INDEX IF EXISTS messages_key; ALTER TABLE messages DROP COLUMN source_key')
    const reopened = openHistoryDb({ db: sqlite })
    assert.equal(reopened.get(conversation.id)!.messages[0]!.text, 'Legacy question')
    assert.ok(sqlite.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'source_key'))
  } finally {
    sqlite.close()
  }
})

test('routing recovery respects each attempt gate while recovering an allowed final reply', () => {
  for (const allowFinal of [false, true]) {
    const events: StreamableEventLike[] = []
    let seq = 0
    const updates: ConversationUpdate[] = []
    let reconciling = false
    const sessionStream = createSessionTurnStream({
      sessionId: 'session',
      emit: raw => {
        // Simulate all live frames being suppressed/missed prior to final reconciliation:
        if (!reconciling) return
        const decoded = decodeUpdate(raw)
        if (decoded) updates.push(decoded)
      },
      getGate: () => ({ gate: (_session, step) => allowFinal && step === 2 }),
    })
    const turn = sessionStream.beginTurn(0)
    for (const [step, text] of [[1, 'Hidden planning text'], [2, 'Allowed final reply']] as const) {
      const attemptId = `attempt-${step}`
      turn.onAssistantStream({ attemptId, turn: 1, step, type: 'start' })
      const event: StreamableEventLike = { seq: seq++, type: 'assistant/message', data: { turn: 1, step, message: { content: [{ type: 'text', text }] } } }
      events.push(event)
      turn.onAssistantEvent(event)
      // Simulate attempt closing without a matching committed `end` stream frame so `reconcile()` must recover from the event log:
      turn.onAssistantStream({ attemptId, turn: 1, step, type: 'end', outcome: { kind: 'aborted' } })
    }
    reconciling = true
    assert.equal(turn.reconcile(events), allowFinal)
    assert.doesNotMatch(JSON.stringify(updates), /Hidden planning text/)
    assert.equal(JSON.stringify(updates).includes('Allowed final reply'), allowFinal)
  }
})
