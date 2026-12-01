import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import {
  MAX_UNIX_SOCKET_BYTES,
  allocateLocalIpcEndpoint,
  connectLocalIpcClient,
  createLocalIpcServer,
  createRpcPeer,
  deriveHandshakeProof,
} from '../src/shared/node/dsh-ipc-transport.ts'

/** In-memory paired Duplex streams where either side can pause writes to deterministically exercise `'drain'`. */
function createControllablePair() {
  let pauseBReceive = false
  const bufferedForB: Buffer[] = []
  let aSide!: Duplex
  let bSide!: Duplex

  aSide = new Duplex({
    highWaterMark: 64,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (pauseBReceive) {
        bufferedForB.push(buf)
        // Leave callback pending when buffered exceeds 64B so `aSide.write()` returns `false`!
        if (bufferedForB.reduce((n, b) => n + b.length, 0) > 64) {
          ;(aSide as Duplex & { _pendingCallback?: () => void })._pendingCallback = callback
          return
        }
      } else {
        bSide.push(buf)
      }
      callback()
    },
  })

  bSide = new Duplex({
    highWaterMark: 64,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      aSide.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      callback()
    },
  })

  return {
    a: aSide,
    b: bSide,
    pauseAtoB() {
      pauseBReceive = true
    },
    resumeAtoB() {
      pauseBReceive = false
      while (bufferedForB.length > 0) bSide.push(bufferedForB.shift()!)
      const cb = (aSide as Duplex & { _pendingCallback?: () => void })._pendingCallback
      ;(aSide as Duplex & { _pendingCallback?: () => void })._pendingCallback = undefined
      cb?.()
    },
  }
}

test('allocateLocalIpcEndpoint enforces <=103 UTF-8 bytes and 0700 private directory permissions on POSIX', t => {
  if (process.platform === 'win32') return
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'viva-ipc-long-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const deepDir = path.join(base, 'a'.repeat(60), 'b'.repeat(60), 'ipc')
  assert.ok(Buffer.byteLength(deepDir, 'utf8') > MAX_UNIX_SOCKET_BYTES)

  const allocated = allocateLocalIpcEndpoint({ preferredDir: deepDir })
  t.after(() => allocated.cleanup())
  assert.ok(Buffer.byteLength(allocated.endpoint, 'utf8') <= MAX_UNIX_SOCKET_BYTES, `socket path too long: ${allocated.endpoint}`)
  const parentStat = fs.lstatSync(path.dirname(allocated.endpoint))
  assert.equal(parentStat.mode & 0o777, 0o700, 'fallback directory must be 0700')
})

test('drain-aware delta coalescing merges backpressured chunks in order and never lets settle or responses overtake deltas', async () => {
  const pair = createControllablePair()
  const sender = createRpcPeer(pair.a)
  const receiver = createRpcPeer(pair.b)

  const receivedEvents: Array<{ kind: string, text?: string }> = []
  receiver.onNotification('session.update', raw => {
    const { update } = raw as { sessionId: string, update: { sessionUpdate: string, kind: string, text?: string, blocks?: Array<{ text: string }> } }
    if (update.kind === 'delta') receivedEvents.push({ kind: 'delta', text: update.text })
    else if (update.kind === 'settle') receivedEvents.push({ kind: 'settle', text: update.blocks?.map(b => b.text).join('') })
    else receivedEvents.push({ kind: update.kind })
  })
  receiver.onRequest('ping', async () => ({ pong: true }))

  sender.notify('session.update', {
    sessionId: 's1',
    update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'start' },
  })

  // Pause receiver to induce real stream backpressure (`write() === false`):
  pair.pauseAtoB()
  const expectedText = Array.from({ length: 200 }, (_, i) => `[chunk-${i}]`).join('')
  for (let i = 0; i < 200; i++) {
    sender.notify('session.update', {
      sessionId: 's1',
      update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'delta', index: 0, blockType: 'text', text: `[chunk-${i}]` },
    })
  }
  assert.ok(sender.stats().coalescedCount > 100, 'backpressured deltas coalesce in place')
  assert.ok(sender.stats().coalescedSlots <= 1, 'bounded to O(active stream blocks)')

  // Now send settle AND an RPC request while still backpressured — neither may overtake the coalesced delta!
  sender.notify('session.update', {
    sessionId: 's1',
    update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'settle', blocks: [{ type: 'text', text: expectedText }] },
  })
  const pingPromise = sender.request<{ pong: boolean }>('ping', {})

  // Resume and wait for RPC round-trip:
  pair.resumeAtoB()
  assert.deepEqual(await pingPromise, { pong: true })

  assert.equal(receivedEvents[0]?.kind, 'start')
  assert.equal(receivedEvents.at(-1)?.kind, 'settle')
  const deltas = receivedEvents.slice(1, -1)
  assert.ok(deltas.length < 15, `expected coalesced deltas (<15 frames for 200 chunks), got ${deltas.length}`)
  assert.equal(deltas.map(d => d.text).join(''), expectedText, 'concatenated deltas match exact wire sequence before settle')

  sender.close()
  receiver.close()
})

test('re-entrant nested bidirectional RPC (DSH -> Backend -> DSH -> reply -> reply) completes without deadlock', async () => {
  const pair = createControllablePair()
  const backend = createRpcPeer(pair.a)
  const dsh = createRpcPeer(pair.b)

  let createdTasks = 0
  dsh.onRequest('session.create', async params => {
    const { cwd } = params as { cwd: string }
    createdTasks += 1
    return { sessionId: `task-${createdTasks}`, cwd }
  })

  backend.onRequest('routing.decide', async params => {
    const { requestId } = params as { requestId: string }
    // Nested reverse call back into DSH on the exact same connection while `routing.decide` is still awaiting!
    const task = await backend.request<{ sessionId: string }>('session.create', { cwd: '/work' })
    return { accepted: true, requestId, taskId: task.sessionId }
  })

  const decided = await dsh.request<{ accepted: boolean, requestId: string, taskId: string }>('routing.decide', { requestId: 'req-1' })
  assert.deepEqual(decided, { accepted: true, requestId: 'req-1', taskId: 'task-1' })

  backend.close()
  dsh.close()
})

test('hard byte bounds reject oversized frames and terminate unterminated runaway lines without OOM', async () => {
  const pair = createControllablePair()
  let closedReason: Error | undefined
  const sender = createRpcPeer(pair.a, { maxFrameBytes: 1024 })
  const receiver = createRpcPeer(pair.b, { maxFrameBytes: 1024, onClose: err => { closedReason = err } })

  await assert.rejects(
    () => sender.request('echo', { big: 'x'.repeat(2048) }),
    /exceeds maxFrameBytes/,
  )

  // Raw unterminated line injected onto stream exceeds maxFrameBytes -> receiver closes immediately:
  pair.b.push(Buffer.alloc(1500, 0x61))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(receiver.isConnected(), false)
  assert.match(closedReason?.message ?? '', /ERR_IPC_FRAME_TOO_LARGE/)

  sender.close()
  receiver.close()
})

test('mutual local socket handshake rejects forged tokens and admits the authentic client', async t => {
  let server: Awaited<ReturnType<typeof createLocalIpcServer>>
  try {
    server = await createLocalIpcServer()
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return
    throw err
  }
  t.after(() => server.close())

  // 1. Unauthenticated / wrong-token probe is rejected without consuming the server slot:
  try {
    await connectLocalIpcClient({ endpoint: server.endpoint, token: '0'.repeat(64), handshakeTimeoutMs: 1000 })
    assert.fail('forged token should have been rejected')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return
  }

  // 2. Authentic client connects and completes mutual HMAC verification:
  const [backendPeer, dshPeer] = await Promise.all([
    server.waitForPeer(3000),
    connectLocalIpcClient({ endpoint: server.endpoint, token: server.token, handshakeTimeoutMs: 3000 }),
  ])
  t.after(() => { backendPeer.close(); dshPeer.close() })

  // 3. Extra connection after peer is already accepted is immediately destroyed:
  await new Promise<void>(resolve => {
    const intruder = net.createConnection(server.endpoint)
    intruder.on('close', () => resolve())
    intruder.on('error', () => resolve())
  })

  dshPeer.onRequest('host.initialize', () => ({ imagePromptEnabled: true, canResume: true }))
  const init = await backendPeer.request<{ imagePromptEnabled: boolean, canResume: boolean }>('host.initialize', {})
  assert.deepEqual(init, { imagePromptEnabled: true, canResume: true })
})

test('interleaved deltas across sessions or blocks preserve strict FIFO order under backpressure while adjacent deltas coalesce', async () => {
  const pair = createControllablePair()
  const sender = createRpcPeer(pair.a)
  const receiver = createRpcPeer(pair.b)

  const received: string[] = []
  receiver.onNotification('session.update', raw => {
    const { sessionId, update } = raw as { sessionId: string, update: { index: number, text: string } }
    received.push(`${sessionId}:${update.index}:${update.text}`)
  })
  receiver.onRequest('flush', () => ({ ok: true }))

  // Trigger backpressure first:
  pair.pauseAtoB()
  sender.notify('session.update', {
    sessionId: 'pad',
    update: { sessionUpdate: 'viva_stream', key: 'kp', kind: 'delta', index: 0, blockType: 'text', text: 'x'.repeat(80) },
  })

  // Interleaved sequence: A1, A2 (adjacent -> coalesce!), B1, A3, idx1, idx0:
  const emitDelta = (sessionId: string, key: string, index: number, text: string) =>
    sender.notify('session.update', {
      sessionId,
      update: { sessionUpdate: 'viva_stream', key, kind: 'delta', index, blockType: 'text', text },
    })

  emitDelta('sA', 'kA', 0, 'A1')
  emitDelta('sA', 'kA', 0, 'A2')
  emitDelta('sB', 'kB', 0, 'B1')
  emitDelta('sA', 'kA', 0, 'A3')
  emitDelta('sA', 'kA', 1, 'I1')
  emitDelta('sA', 'kA', 0, 'A4')

  const done = sender.request('flush', {})
  pair.resumeAtoB()
  await done

  assert.deepEqual(received.slice(1), [
    'sA:0:A1A2',
    'sB:0:B1',
    'sA:0:A3',
    'sA:1:I1',
    'sA:0:A4',
  ])

  sender.close()
  receiver.close()
})

test('oversized non-delta notifications throw synchronously instead of silently dropping frames', () => {
  const pair = createControllablePair()
  const sender = createRpcPeer(pair.a, { maxFrameBytes: 256 })
  const receiver = createRpcPeer(pair.b, { maxFrameBytes: 256 })

  assert.throws(
    () => sender.notify('session.update', {
      sessionId: 's1',
      update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'settle', blocks: [{ type: 'text', text: 'y'.repeat(512) }] },
    }),
    /exceeds maxFrameBytes/,
  )

  sender.close()
  receiver.close()
})

test('client hello sends role-separated HMAC proof and never exposes raw bootstrap token on wire', async t => {
  const allocated = allocateLocalIpcEndpoint()
  t.after(() => allocated.cleanup())

  const rawToken = 'f'.repeat(64)
  let capturedWire = ''
  const rogueServer = net.createServer(socket => {
    socket.on('data', chunk => {
      capturedWire += chunk.toString('utf8')
      socket.destroy()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      rogueServer.once('error', reject)
      rogueServer.listen(allocated.endpoint, () => resolve())
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return
    throw err
  }
  t.after(() => new Promise<void>(resolve => rogueServer.close(() => resolve())))

  try {
    await connectLocalIpcClient({
      endpoint: allocated.endpoint,
      token: rawToken,
      handshakeTimeoutMs: 1000,
    })
    assert.fail('rogue server must fail client verification')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return
  }
  assert.equal(capturedWire.includes(rawToken), false, 'raw bootstrap secret must never be written to the socket')
  assert.equal(capturedWire.includes(deriveHandshakeProof(rawToken, 'dsh')), true, 'client sends only role-separated HMAC proof')
  assert.equal(capturedWire.includes(deriveHandshakeProof(rawToken, 'backend')), false)
})

test('notify with onFlushed settles callback for both ordinary frames and delta frames including backpressure', async () => {
  const pair = createControllablePair()
  const sender = createRpcPeer(pair.a)
  const receiver = createRpcPeer(pair.b)
  const seen: string[] = []
  receiver.onNotification('session.update', raw => {
    const update = (raw as { update: { kind: string, text?: string } }).update
    seen.push(`${update.kind}:${update.text ?? ''}`)
  })

  pair.pauseAtoB()
  let deltaFlushed = false
  sender.notify('session.update', {
    sessionId: 's1',
    update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'delta', index: 0, blockType: 'text', text: 'A' },
  })
  sender.notify(
    'session.update',
    {
      sessionId: 's1',
      update: { sessionUpdate: 'viva_stream', key: 'k1', kind: 'delta', index: 0, blockType: 'text', text: 'B' },
    },
    err => {
      assert.equal(err, null)
      deltaFlushed = true
    },
  )
  assert.equal(deltaFlushed, false)

  pair.resumeAtoB()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(deltaFlushed, true)
  assert.deepEqual(seen, ['delta:A', 'delta:B'])

  sender.close()
  receiver.close()
})
