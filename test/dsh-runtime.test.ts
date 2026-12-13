import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import { createDshBridge } from '../src/backend/dsh-bridge.ts'
import { dshEnv, dshHomeFor, dshRuntime } from '../src/backend/dsh-runtime.ts'
import { CRASH_WINDOW_MS, RESTART_DELAYS_MS, restartDelay } from '../src/shared/restart-delay.ts'
import { createFakeHostChild, createInMemoryHostIpc, type FakeHostChild } from './fixtures/in-memory-host-ipc.ts'
import { testRequests } from './fixtures/request-routing.ts'

test("dsh gets the user's environment without anything that steers dsh, then what the app sets", () => {
  const base = {
    PATH: '/usr/bin',
    HOME: '/Users/a',
    DSH_HOME: '/Users/a/.dsh',
    DSH_WEB_SEARCH_PROVIDER: 'from-shell',
    dsh_node: '/opt/node',
    DEEPSEEK_BASE_URL: 'https://gateway.internal',
    DEEPSEEK_API_KEY: 'users-own',
    ELECTRON_RUN_AS_NODE: '',
    VIVA_MODEL_KEY_OLD: 'stale',
    OPENAI_API_KEY: 'kept',
  }
  const env = dshEnv({ base, dshHome: '/data/Viva/dsh', runtime: { electron: true }, settings: { DEEPSEEK_API_KEY: 'app-key' } })
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/Users/a',
    OPENAI_API_KEY: 'kept',
    DSH_HOME: '/data/Viva/dsh',
    DSH_WEB_SEARCH_PROVIDER: 'deepseek-search-api',
    DSH_AGENTS_HOME: path.join('/data/Viva/dsh', 'agents'),
    ELECTRON_RUN_AS_NODE: '1',
    DEEPSEEK_API_KEY: 'app-key',
  })
  assert.equal(dshEnv({ base, dshHome: '/h', runtime: { electron: false }, settings: {} }).ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(dshHomeFor('/data/Viva'), path.join('/data/Viva', 'dsh'))
  assert.deepEqual(dshRuntime({ env: {}, execPath: '/apps/Viva' }), { nodeBin: '/apps/Viva', electron: true })
})

test('DSH searches with the app default and honors an explicit profile provider on the same model route', async t => {
  const env = dshEnv({ base: {}, dshHome: '/h', runtime: { electron: true }, settings: {} })
  t.mock.property(process, 'env', { ...process.env, ...env })
  for (const searchProvider of [undefined, 'private-search']) {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(WebRuntime, { searchProvider })
    for (const id of ['deepseek-official', 'deepseek-search-api', 'private-search']) {
      ctx.web.registerSearchProvider({ id, available: () => true,
        search: async () => ({ content: id, sources: [], truncated: false }) })
    }
    const result = await ctx.web.search({ query: 'route probe', llmProvider: 'deepseek-official' })
    assert.equal(result.content, searchProvider ?? 'deepseek-search-api')
  }
})

test('a crashed dsh is started again, waiting longer each time, until it keeps crashing', () => {
  const now = 1_000_000
  assert.deepEqual([1, 2, 3].map(n => restartDelay(Array.from({ length: n }, (_, i) => now - i), now)), RESTART_DELAYS_MS)
  assert.equal(restartDelay([now - 3, now - 2, now - 1, now], now), null)
  assert.equal(restartDelay([now - CRASH_WINDOW_MS - 1, now - CRASH_WINDOW_MS, now], now), RESTART_DELAYS_MS[0], 'old crashes do not count')
})

function bridgeWith(t: TestContext, { platform = 'darwin' }: { platform?: string } = {}) {
  const spawned: Array<{ command: string, args: readonly string[], child: FakeHostChild }> = []
  const exits: Array<{ code: number | null, signal: string | null, message: string }> = []
  const errors: Array<{ type: string, [key: string]: unknown }> = []
  const { ipcFactory, hostPeer } = createInMemoryHostIpc()
  hostPeer.onRequest('host.initialize', () => new Promise(() => {}))
  const spawnFn = ((command: string, args: readonly string[]) => {
    const child = createFakeHostChild()
    spawned.push({ command, args, child })
    return child
  }) as unknown as Parameters<typeof createDshBridge>[0]['spawnFn']
  const bridge = createDshBridge({
    routing: testRequests(),
    dshBin: '/app/dsh.js',
    nodeBin: '/apps/Viva',
    profile: 'viva',
    cwd: '/w',
    emit: event => { if (event.type === 'error') errors.push(event) },
    spawnFn,
    ipcFactory,
    platform,
    onExit: exit => { exits.push(exit) },
  })
  bridge.start().catch(() => {})
  t.after(() => spawned.forEach(({ child }) => { if (child.exitCode === null) child.exit(0) }))
  return { bridge, spawned, exits, errors, hostPeer }
}

test('dsh dying on its own goes to onExit, not to the window; stopping it on purpose goes nowhere', async t => {
  const { spawned, exits, errors } = bridgeWith(t)
  await new Promise(resolve => setImmediate(resolve))
  spawned[0]!.child.exit(1)
  assert.deepEqual([exits.length, errors.length], [1, 0])
  assert.match(exits[0]!.message, /dsh 已退出（1）/)

  const second = bridgeWith(t)
  await new Promise(resolve => setImmediate(resolve))
  const stopped = second.bridge.dispose()
  second.spawned[0]!.child.exit(0)
  await stopped
  assert.deepEqual(second.exits, [])
})

test('on Windows the whole process tree is ended when dsh does not stop by itself', async t => {
  const { bridge, spawned, hostPeer } = bridgeWith(t, { platform: 'win32' })
  await new Promise(resolve => setImmediate(resolve))
  const stopped = bridge.dispose()
  assert.equal(spawned[0]!.child.connected, false, 'dsh is first asked to stop by disconnecting IPC and closing host RPC')
  assert.equal(hostPeer.isConnected(), false)
  await new Promise(resolve => setTimeout(resolve, 1_600))
  assert.deepEqual(spawned.slice(1).map(({ command, args }) => [command, ...args]), [['taskkill', '/pid', '4321', '/T', '/F']])
  spawned[0]!.child.exit(1)
  await stopped
})
