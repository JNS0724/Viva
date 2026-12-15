import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/renderer/state.ts'
import { earlierRows } from '../src/renderer/selectors.ts'

/** The one timeline in the window: the segments before the current one, and how they read. */

const DAY = 86_400_000
const NOW = new Date(2026, 9, 21, 15, 0).getTime()
const msg = (seq: number, role: string, text: string, at: number): SegmentMessage => ({ seq, role, text, receipt: null, at })
const segment = (id: string, cwd: string | null, messages: readonly SegmentMessage[]): Segment => ({ id, cwd, parentId: null, createdAt: messages[0]?.at ?? 0, messages })
const earlierOf = (segments: readonly Segment[], hasMore = false): State['earlier'] => ({ segments, hasMore, loading: false })

test('archiving a windowed conversation preserves its absolute message seq offset', () => {
  const loaded = reduce(initialState, {
    type: 'history_loaded',
    conversationId: 'persisted-old',
    offset: 120,
    messages: [{ role: 'user', text: 'windowed question', receipt: null }],
    savedAt: NOW,
  })
  const pending = reduce(loaded, { type: 'new_session', at: 10 })
  assert.equal(pending.earlier.segments[0]?.id, 'persisted-old')
  assert.equal(pending.earlier.segments[0]?.messages[0]?.seq, 120)
  assert.equal(pending.conversationId, null)
  assert.equal(pending.historyOffset, 0)
  const paged = reduce(pending, { type: 'earlier_loaded', segments: [{ ...pending.earlier.segments[0]! }], hasMore: false })
  assert.equal(paged.earlier.segments.length, 1, 'later history pages cannot duplicate the archived segment')
})

test('a saved relative path cannot acquire the fallback workspace when the topic is archived', () => {
  const fallback = { ...initialState, info: { ...initialState.info, cwd: '/b' } }
  for (const cwd of [null, '/a', '/b']) {
    const restored = reduce(fallback, { type: 'history_loaded', cwd, conversationId: 'old',
      messages: [{ role: 'assistant', text: 'report.md', receipt: null }] })
    const next = reduce(restored, { type: 'new_session', at: NOW })
    const message = earlierRows(next.earlier).find(row => row.kind === 'message')
    assert.equal(message?.cwd, cwd === '/b' ? '/b' : null)
  }
})

test('appending topics reuses old rows; prepending history and crossing midnight rebuild affected boundaries', () => {
  let reads = 0
  const a = segment('a', '/w', [{ ...msg(0, 'user', 'old', NOW), get text() { reads++; return 'old' } }])
  const first = earlierRows(earlierOf([a]), { now: NOW })
  assert.equal(reads, 1)
  const b = segment('b', '/w', [msg(0, 'assistant', 'new', NOW)])
  const appended = earlierRows(earlierOf([a, b]), { now: NOW })
  assert.equal(reads, 1, 'unchanged messages are not reconverted')
  assert.equal(appended[0], first[0])
  assert.equal(appended[1], first[1])
  const before = segment('before', '/w', [msg(0, 'user', 'earlier today', NOW - 1000)])
  const prepended = earlierRows(earlierOf([before, a, b]), { now: NOW })
  assert.equal(prepended.filter(row => row.kind === 'day').length, 1, 'same-day prepend must remove the former leading divider')
  const tomorrow = earlierRows(earlierOf([a, b]), { now: NOW + DAY })
  assert.equal(tomorrow[0]?.kind === 'day' ? tomorrow[0].label : null, '昨天', 'day cache cannot keep today after midnight')
})

test('earlier segments arrive in pages and go before those already shown, each once', () => {
  const loading = reduce(initialState, { type: 'earlier_loading' })
  assert.equal(loading.earlier.loading, true)
  const b = segment('b', '/w', [msg(0, 'user', '二', NOW - DAY)])
  const first = reduce(loading, { type: 'earlier_loaded', segments: [b], hasMore: true })
  assert.deepEqual([first.earlier.segments.map((s) => s.id), first.earlier.hasMore, first.earlier.loading], [['b'], true, false])
  const a = segment('a', '/w', [msg(0, 'user', '一', NOW - 2 * DAY)])
  const more = reduce(first, { type: 'earlier_loaded', segments: [a, b], hasMore: false })
  assert.deepEqual([more.earlier.segments.map((s) => s.id), more.earlier.hasMore], [['a', 'b'], false])
})

test('when the conversation goes on in another folder, what was said so far stays above, and the new part starts empty', () => {
  const talking: State = {
    ...initialState,
    conversationId: 'c1',
    historyOffset: 50,
    info: { ...initialState.info, mode: 'live', cwd: '/w/viva' },
    messages: [{ id: 'm50', role: 'user', text: '做周报', shown: 4, open: false, receipt: null }],
  }
  const moved = reduce(talking, { type: 'workdir_switched', info: { ...initialState.info, mode: 'live', cwd: '/w/site', sessionId: 's2' } })
  assert.deepEqual(moved.messages, [])
  assert.equal(moved.conversationId, null)
  assert.equal(moved.info.cwd, '/w/site')
  const kept = moved.earlier.segments.at(-1)!
  assert.deepEqual([kept.id, kept.cwd, kept.offset, kept.messages.map((m: SegmentMessage) => [m.seq, m.role, m.text])], ['c1', '/w/viva', 50, [[50, 'user', '做周报']]])
  assert.ok(Number.isFinite(kept.messages[0]!.at))
  assert.deepEqual(talking.earlier.segments, [], 'the state given is left as it was')
})

test('the timeline reads by day, says where the folder changed, and the current part follows on', () => {
  const earlier = earlierOf([
    segment('a', '/w/viva', [msg(0, 'user', '周报', NOW - DAY), msg(1, 'assistant', '写好了', NOW - DAY + 1000)]),
    segment('b', '/w/site', [msg(0, 'user', '首页按钮', NOW - 1000)]),
  ])
  const rows = earlierRows(earlier, { currentCwd: '/w/site', now: NOW })
  assert.deepEqual(rows.map((row) => row.kind === 'message' ? `${row.role}:${row.text}` : row.kind === 'day' ? `day:${row.label}` : row.kind === 'workdir' ? `workdir:${row.cwd}` : row.kind), [
    'day:昨天', 'user:周报', 'assistant:写好了', 'workdir:/w/site', 'day:今天', 'user:首页按钮',
  ])
  assert.ok(rows.filter((row) => row.kind === 'message').every((row) => typeof row.id === 'string'), 'each message keyed for the view')

  const switchedSince = earlierRows(earlier, { currentCwd: '/w/other', now: NOW })
  assert.deepEqual(switchedSince.at(-1), { kind: 'workdir', cwd: '/w/other', continues: false, segment: null }, 'the folder the current part is in, when it changed')
  const wentOn = earlierRows(earlier, { currentCwd: '/w/other', now: NOW, currentContinues: true })
  const lastRow = wentOn.at(-1)
  assert.equal(lastRow?.kind === 'workdir' ? lastRow.continues : false, true, 'the conversation went on in that folder: the line says so')
  const older = earlierRows(earlierOf([segment('x', null, [msg(0, 'user', '很久以前', NOW - 30 * DAY)])]), { currentCwd: '/w', now: NOW })
  assert.equal(older[0]?.kind === 'day' ? older[0].label : null, '9 月 21 日')
})
