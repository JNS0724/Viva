import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDshBridge, switchingMessage } from '../src/backend/dsh-bridge.ts'
import { ResumeError } from '../src/backend/resume-failure.ts'
import { HOST_RPC_INVALID_PARAMS, HostRpcError, type HostConfigOption } from '../src/shared/dsh-host-protocol.ts'
import { setLocale } from '../src/shared/i18n/locale.ts'
import { createFakeHostChild, createInMemoryHostIpc } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'

const CURRENT = 'live-current'
const OLDER = 'live-older'
const OPTIONS: readonly HostConfigOption[] = [
  { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'v4', options: [{ value: 'v4', name: 'V4' }] },
]

function bridgeWith({
  failClose = false,
  slow = null as Promise<void> | null,
  hangFork = false,
}: {
  failClose?: boolean
  slow?: Promise<void> | null
  hangFork?: boolean
} = {}) {
  const log: string[][] = []
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  const child = createFakeHostChild()
  hostPeer.onRequest('host.initialize', async () => ({ imagePromptEnabled: false, canResume: true }))
  hostPeer.onRequest('session.create', async raw => {
    const params = raw as { cwd: string }
    log.push(['newSession', params.cwd])
    return { sessionId: CURRENT, configOptions: OPTIONS }
  })
  hostPeer.onRequest('session.resume', async raw => {
    const params = raw as { sessionId: string, cwd: string }
    log.push(['resumeSession', params.sessionId])
    if (params.sessionId === 'gone') {
      throw new HostRpcError(HOST_RPC_INVALID_PARAMS, 'Invalid params', { details: `session is not resumable: ${params.sessionId}` })
    }
    if (params.sessionId === 'flaky') throw new Error('read ECONNRESET')
    if (slow) await slow
    return { configOptions: OPTIONS }
  })
  hostPeer.onRequest('session.close', async raw => {
    const params = raw as { sessionId: string }
    log.push(['closeSession', params.sessionId])
    if (failClose) throw new Error('close failed')
    return {}
  })
  hostPeer.onRequest('session.cancel', async () => ({}))
  hostPeer.onRequest('routing.bind', async () => ({}))
  hostPeer.onRequest('routing.foreground', async () => ({}))
  hostPeer.onRequest('session.prompt', async raw => {
    const params = raw as { sessionId: string }
    log.push(['prompt', params.sessionId])
    return { stopReason: 'end_turn', finalReply: false }
  })
  if (hangFork) {
    hostPeer.onRequest('session.fork', () => new Promise(() => {}))
  }
  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/fake/dsh',
    profile: 'viva',
    cwd: '/work',
    spawnFn: (() => child) as never,
    ipcFactory,
    emit: () => {},
  })
  return { log, bridge, child }
}

const calls = (log: string[][], after: number) => log.slice(after).map(entry => entry.join(' '))

test('a bridge loaded before language initialization rejects switching prompts in the active language', async () => {
  let release!: () => void
  const { bridge, child } = bridgeWith({ slow: new Promise<void>(resolve => { release = resolve }) })
  await bridge.start()
  const going = bridge.switchSession(OLDER, '/work', { exactly: true })
  try {
    for (const locale of ['en', 'zh-CN', 'en'] as const) {
      setLocale(locale)
      await assert.rejects(bridge.prompt('User text'), locale === 'en' ? /Switching conversations/ : /正在切换会话/)
    }
  } finally {
    release()
    await going
    child.exit(0)
    await bridge.dispose()
    setLocale('zh-CN')
  }
})

test('a session dsh holds no more (said in the RPC error data) is gone; the agent stays on its session, nothing opened', async () => {
  const { log, bridge, child } = bridgeWith()
  await bridge.start()
  const from = log.length
  await assert.rejects(bridge.switchSession('gone', '/work', { exactly: true }), (err: unknown) => err instanceof ResumeError && err.reason === 'gone')
  assert.deepEqual(calls(log, from), ['resumeSession gone'], 'the session in use not closed, no new one')
  const back = await bridge.switchSession(OLDER, '/work', { exactly: true })
  assert.deepEqual([back.sessionId, back.resumed], [OLDER, true])
  for (let i = 0; i < 200 && calls(log, from).length < 3; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(calls(log, from).slice(1), [`resumeSession ${OLDER}`, `closeSession ${CURRENT}`], 'left only once the other is resumed')
  child.exit(0)
  await bridge.dispose()
})

test('a fault on the way may work when tried again: unavailable, and the agent stays where it was', async () => {
  const { log, bridge, child } = bridgeWith()
  await bridge.start()
  const from = log.length
  await assert.rejects(bridge.switchSession('flaky', '/work', { exactly: true }), (err: unknown) => err instanceof ResumeError && err.reason === 'unavailable')
  assert.deepEqual(calls(log, from), ['resumeSession flaky'])
  child.exit(0)
  await bridge.dispose()
})

test('while a topic is taken up the bridge says it is switching, so no question goes to the session being left', async () => {
  const { bridge, child } = bridgeWith()
  await bridge.start()
  assert.equal(bridge.isSwitching(), false)
  const going = bridge.switchSession(OLDER, '/work', { exactly: true })
  assert.equal(bridge.isSwitching(), true, 'from the moment it starts')
  await going
  assert.equal(bridge.isSwitching(), false)
  await assert.rejects(bridge.switchSession('gone', '/work', { exactly: true }))
  assert.equal(bridge.isSwitching(), false, 'and after a failure too')
  child.exit(0)
  await bridge.dispose()
})

test('a question while a topic is being taken up is refused; none reaches the session being left', async () => {
  let release!: () => void
  const { log, bridge, child } = bridgeWith({ slow: new Promise<void>(resolve => { release = resolve }) })
  await bridge.start()
  const going = bridge.switchSession(OLDER, '/work', { exactly: true })
  await assert.rejects(bridge.prompt('趁切换的时候问一句'), new RegExp(switchingMessage()))
  release()
  await going
  assert.equal(log.some(([kind]) => kind === 'prompt'), false, 'no turn was started')
  child.exit(0)
  await bridge.dispose()
})

test('a question while going back is prepared (the session still being forked) is refused too', async t => {
  const { log, bridge, child } = bridgeWith({ hangFork: true })
  await bridge.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const going = bridge.fork({ before: 0 })
  assert.equal(bridge.isSwitching(), true, 'from the moment going back starts, before the switch itself')
  await assert.rejects(bridge.prompt('趁回退的时候问一句'), new RegExp(switchingMessage()))
  t.mock.timers.tick(60_000)
  const result = await going
  t.mock.timers.reset()
  assert.equal(result.ok, false)
  assert.equal(bridge.isSwitching(), false, 'and let go when it is over')
  assert.equal(log.some(([kind]) => kind === 'prompt'), false, 'no turn was started')
  child.exit(0)
  await bridge.dispose()
})

test('the session left failing to close does not undo going over: the agent is on the one resumed', async () => {
  const { bridge, child } = bridgeWith({ failClose: true })
  await bridge.start()
  const went = await bridge.switchSession(OLDER, '/work', { exactly: true })
  assert.deepEqual([went.sessionId, went.resumed], [OLDER, true])
  child.exit(0)
  await bridge.dispose()
})
