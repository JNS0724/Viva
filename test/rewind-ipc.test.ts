import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIndependentHistory as openHistoryDb } from './fixtures/independent-history.ts'
import type { StoredMessage } from '../src/backend/history-schema.ts'
import type { Channel, ChannelArgs, IpcRegistry } from '../src/shared/ipc-contract.ts'
import type { Step } from '../plugins/trace/lib/steps.ts'
import { openTraceDb, type SideEffectStepRow } from '../plugins/trace/lib/store.ts'
import { registerRewindIpc } from '../src/backend/rewind-ipc.ts'

/**
 * Going back to something the user said, from the window (phase 2): the agent forks to before that turn, the
 * timeline goes on in a new segment with what came before it and the new words, and the path left behind folds.
 */

const user = (text: string) => ({ role: 'user', text, receipt: null })
const answer = (text: string) => ({ role: 'assistant', text, receipt: null })

type Dependencies = Parameters<typeof registerRewindIpc>[1]
type Selection = Parameters<Parameters<Dependencies['selectSession']>[0]>[0]
type History = ReturnType<typeof openHistoryDb>
type RewindReply = { ok: false, problem: string } | {
  ok: true,
  conversation: NonNullable<ReturnType<History['get']>>['conversation'] & { messages: StoredMessage[] },
  folds: ReturnType<History['foldsOf']>,
}

function setup({ busy = false, forkResult, traceSteps }: { busy?: boolean, forkResult?: Awaited<ReturnType<Selection['forkAgent']>>, traceSteps?: (session: string) => Step[] } = {}) {
  let n = 0
  const db = openHistoryDb({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-')), 'history.db'), newId: () => `c${++n}` })
  let current = db.save(db.create({ sessionId: 's1', cwd: '/w', parentId: null }), [user('做周报'), answer('写好了'), user('太正式了'), answer('改了')])
  const forks: Array<Parameters<Selection['forkAgent']>[0]> = []
  const switches: Array<[string | null, string | null | undefined]> = []
  const listeners = new Map<Channel, (...args: unknown[]) => unknown>()
  const ipc: Pick<IpcRegistry, 'handle'> = { handle(channel, listener) {
    listeners.set(channel, (...args) => listener({}, ...(args as ChannelArgs<typeof channel>)))
  } }
  const call = async <T>(channel: Channel, ...args: unknown[]): Promise<T> => {
    const listener = listeners.get(channel)
    assert.ok(listener)
    return await listener(...args) as T
  }
  registerRewindIpc(ipc, {
    db,
    current: () => current,
    isBusy: () => busy,
    agentInfo: () => ({ mode: 'live', model: 'V4' }),
    selectSession: async work => work({ select: next => { current = next }, forkAgent: async (request) => {
      forks.push(request)
      return forkResult ?? { ok: true, info: { sessionId: 's2', mode: 'live', model: 'V4', cwd: '/w' } }
    },
    switchAgent: async (sessionId, cwd) => {
      switches.push([sessionId, cwd])
      return { sessionId, cwd, resumed: true, mode: 'live', model: 'V4' }
    } }),
    traceDb: () => (traceSteps ? {
      sideEffectStepsOf: (session: string, since: number): SideEffectStepRow[] =>
        traceSteps(session)
          .filter((step): step is Extract<Step, { kind: 'tool' }> =>
            step.kind === 'tool' && step.at >= since
            && (step.name === 'write' || step.name === 'edit' || step.name === 'bash')
            && !['failed', 'rejected', 'denied', 'cancelled'].includes(step.status))
          .map((step) => {
            const raw = step.args as Record<string, unknown>
            const args: Record<string, string> = {}
            if (typeof raw?.file_path === 'string') args.file_path = raw.file_path
            if (typeof raw?.command === 'string') args.command = raw.command.slice(0, 200)
            return { at: step.at, kind: 'tool', name: step.name, status: step.status, args }
          }),
    } : null),
  })
  const handlers = {
    'timeline:folded': (_event: unknown, id: string) => call<{ messages: StoredMessage[] }>('timeline:folded', id),
    'timeline:switch-path': (_event: unknown, id: string) => call<RewindReply>('timeline:switch-path', id),
    'timeline:rewind-effects': (_event: unknown, request: unknown) => call<unknown>('timeline:rewind-effects', request),
  }
  const rewind = (request: unknown) => call<RewindReply>('timeline:rewind', request)
  return { db, rewind, forks, switches, handlers, current: () => current }
}

test('going back to a question forks before it and goes on in a new segment; the old path folds there', async () => {
  const { db, rewind, forks, current } = setup()
  const before = current()

  const result = await rewind({ words: '太正式了', occurrence: 0, keep: 2, text: '口语一点' })

  assert.deepEqual(forks, [{ words: '太正式了', occurrence: 0 }])
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(result.conversation.messages.map((m) => m.text), ['做周报', '写好了'], 'what came before it, for the window')
  assert.deepEqual(result.folds, [{ id: before.id, at: 2, count: 2, kind: 'path' }])
  assert.equal(current().id, result.conversation.id)
  assert.equal(current().sessionId, 's2')
  const stored = db.get(current().id)!.messages
  assert.deepEqual(stored.map((m) => m.text), ['做周报', '写好了', '口语一点'], 'stored at once, the new words with it')
  assert.equal(typeof stored[2]?.sourceId, 'string', 'rewound message always receives a verified sourceId for exact follow-up dedup')
  assert.equal((result as { sourceId?: string, newSource?: boolean }).sourceId, stored[2]?.sourceId)
  assert.equal((result as { sourceId?: string, newSource?: boolean }).newSource, true)
  assert.deepEqual(db.segmentsBefore(current().id).segments, [], 'the old path is folded, not before it in the timeline')
})

test('nothing moves while the agent works, for words not stored there, or when the agent cannot go back', async () => {
  const busy = setup({ busy: true })
  assert.deepEqual(await busy.rewind({ words: '太正式了', keep: 2, text: 'x' }), { ok: false, problem: '先停止当前任务，再回到前面重来' })

  const other = setup()
  const mismatch = await other.rewind({ words: '没说过', keep: 2, text: 'x' })
  assert.equal(mismatch.ok, false)
  assert.deepEqual(other.forks, [], 'the agent is not asked when the timeline does not have those words there')

  const refused = setup({ forkResult: { ok: false, reason: 'invalid' } })
  const kept = refused.current()
  const result = await refused.rewind({ words: '太正式了', keep: 2, text: 'x' })
  assert.ok(!result.ok)
  assert.match(result.problem, /找不到/)
  assert.equal(refused.current(), kept, 'the conversation on screen stays')
  assert.deepEqual(refused.db.foldsOf(kept.id), [])
})

test('a folded path can be read, and switched back to: the one on screen folds in its place', async () => {
  const { db, rewind, current, handlers, switches } = setup()
  const first = current()
  await rewind({ words: '太正式了', keep: 2, text: '口语一点' })
  const second = current()

  const folded = await handlers['timeline:folded']({}, first.id)
  assert.deepEqual(folded.messages.map(({ key, ...message }) => message), [user('太正式了'), answer('改了')], 'what folded, after the shared part')

  const back = await handlers['timeline:switch-path']({}, first.id)
  assert.ok(back.ok, JSON.stringify(back))
  assert.deepEqual(switches, [['s1', '/w']], 'the agent goes back to that path’s own session')
  assert.equal(current().id, first.id)
  assert.deepEqual(back.conversation.messages.map((m) => m.text), ['做周报', '写好了', '太正式了', '改了'])
  assert.deepEqual(back.folds, [{ id: second.id, at: 2, count: 1, kind: 'path' }], 'the path just left hangs where they part')
  assert.deepEqual(db.foldsOf(second.id), [])
  assert.equal(db.latest()!.conversation.id, first.id)

  assert.equal((await handlers['timeline:switch-path']({}, 'nope')).ok, false, 'only a path folded off this one')
})

test('before going back, what the part that would fold did to the computer: its session’s steps from that message on', async () => {
  const steps: Step[] = []
  const { db, handlers, current } = setup({ traceSteps: (sessionId) => (sessionId === 's1' ? steps : []) })
  const at = db.timelineOf(current().id)[2].at
  steps.push(
    { seq: 1, at: at - 1, kind: 'tool', callId: 'fixture-call', name: 'write', args: { file_path: '/w/before.md' }, status: 'completed' },
    { seq: 2, at: at + 1, kind: 'tool', callId: 'fixture-call', name: 'write', args: { file_path: '/w/summary.md' }, status: 'completed' },
    { seq: 3, at: at + 2, kind: 'tool', callId: 'fixture-call', name: 'bash', args: { command: 'git add summary.md' }, status: 'completed' },
  )

  assert.deepEqual(await handlers['timeline:rewind-effects']({}, { keep: 2 }), {
    files: [{ path: '/w/summary.md', times: 1 }], commands: ['git add summary.md'],
  })
  assert.deepEqual(await handlers['timeline:rewind-effects']({}, { keep: 9 }), { files: [], commands: [] }, 'nothing past the end')
  const blind = setup()
  assert.deepEqual(await blind.handlers['timeline:rewind-effects']({}, { keep: 0 }), { files: [], commands: [] }, 'no trace, nothing to say')

  // Real trace.db narrow query produces the exact same side effects as full step scans.
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-trace-'))
  const realTrace = openTraceDb({ file: path.join(traceDir, 'trace.db') })
  try {
    realTrace.recordSteps('s1', [
      { seq: 1, at: at - 1, kind: 'tool', callId: 'c0', name: 'write', args: { file_path: '/w/before.md', content: 'x'.repeat(20_000) }, status: 'completed' },
      { seq: 2, at: at + 1, kind: 'tool', callId: 'c1', name: 'write', args: { file_path: '/w/summary.md', content: 'y'.repeat(20_000) }, status: 'completed' },
      { seq: 3, at: at + 2, kind: 'tool', callId: 'c2', name: 'edit', args: { file_path: '/w/summary.md', old_string: 'a', new_string: 'b' }, status: '' },
      { seq: 4, at: at + 3, kind: 'tool', callId: 'c3', name: 'bash', args: { command: 'git add summary.md' }, status: 'completed' },
      { seq: 5, at: at + 4, kind: 'tool', callId: 'c4', name: 'bash', args: { command: 'rm -rf /nope' }, status: 'denied' },
      { seq: 6, at: at + 5, kind: 'tool', callId: 'c5', name: 'write', args: { file_path: 123 as unknown as string }, status: 'completed' },
    ])
    const narrow = realTrace.sideEffectStepsOf('s1', at)
    assert.deepEqual(narrow, [
      { at: at + 1, kind: 'tool', name: 'write', status: 'completed', args: { file_path: '/w/summary.md' } },
      { at: at + 2, kind: 'tool', name: 'edit', status: '', args: { file_path: '/w/summary.md' } },
      { at: at + 3, kind: 'tool', name: 'bash', status: 'completed', args: { command: 'git add summary.md' } },
      { at: at + 5, kind: 'tool', name: 'write', status: 'completed', args: {} },
    ])
  } finally {
    realTrace.close()
    fs.rmSync(traceDir, { recursive: true, force: true })
  }
})

test('requests are checked before anything else', async () => {
  const { rewind, forks } = setup()
  for (const bad of [null, { words: '', keep: 0, text: 'x' }, { words: '做周报', keep: -1, text: 'x' }, { words: '做周报', keep: 0, text: '' }, { words: '做周报', keep: 0, text: 'x', occurrence: 1.5 }]) {
    await assert.rejects(rewind(bad), /invalid rewind/)
  }
  assert.deepEqual(forks, [])
})

test('rewinding a message with sourceId forwards sourceId to forkAgent for exact native turn matching', async () => {
  const { db, rewind, forks, current } = setup()
  const cid = current()
  const firstSourceId = '11111111-1111-4111-8111-111111111111'
  const secondSourceId = '22222222-2222-4222-8222-222222222222'
  db.save(cid, [
    { role: 'user', text: '修一下超时问题', receipt: null, sourceId: firstSourceId },
    answer('关于「修一下超时问题」的分析如下'),
    { role: 'user', text: '直接改吧', receipt: null, sourceId: secondSourceId, quote: { text: '关于「修一下超时问题」的分析如下' } },
    answer('已修改'),
  ])
  const result = await rewind({ words: '修一下超时问题', occurrence: 0, keep: 0, text: '先只加日志' })
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepEqual(forks, [{ words: '修一下超时问题', occurrence: 0, sourceId: firstSourceId }])
})
