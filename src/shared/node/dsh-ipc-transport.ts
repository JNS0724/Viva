import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import {
  DSH_HOST_PROTOCOL_VERSION,
  HOST_RPC_INTERNAL_ERROR,
  HOST_RPC_INVALID_REQUEST,
  HOST_RPC_METHOD_NOT_FOUND,
  HostRpcError,
  isDeltaSessionUpdate,
  type HostHelloFrame,
} from '../dsh-host-protocol.ts'

/** macOS `sockaddr_un.sun_path` is 104 bytes including the trailing NUL terminator (103 UTF-8 bytes max). */
export const MAX_UNIX_SOCKET_BYTES = 103
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_PENDING_WRITE_BYTES = 32 * 1024 * 1024
export const DEFAULT_MAX_COALESCED_DELTA_BYTES = 512 * 1024
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

const CLIENT_PROOF_DOMAIN = 'viva-host-hello:dsh:v1'
const SERVER_PROOF_DOMAIN = 'viva-host-hello:backend:v1'

export interface RpcPeerOptions {
  readonly maxFrameBytes?: number
  readonly maxPendingWriteBytes?: number
  readonly maxCoalescedDeltaBytes?: number
  readonly onClose?: (error?: Error) => void
}

export interface RpcCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

type RequestHandler = (params: unknown) => unknown | Promise<unknown>
type NotificationHandler = (params: unknown) => void

interface QueuedRawFrame {
  readonly kind: 'raw'
  readonly line: string
  readonly bytes: number
  readonly onFlushed?: (error?: Error | null) => void
}

interface QueuedDeltaFrame {
  readonly kind: 'delta'
  readonly sessionId: string
  readonly key: string
  readonly index: number
  readonly blockType: 'text' | 'reasoning'
  text: string
  bytes: number
}

type QueuedItem = QueuedRawFrame | QueuedDeltaFrame

interface SerializedFrame {
  readonly line: string
  readonly bytes: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function deriveHandshakeProof(token: string, role: 'dsh' | 'backend'): string {
  const domain = role === 'dsh' ? CLIENT_PROOF_DOMAIN : SERVER_PROOF_DOMAIN
  return createHmac('sha256', token).update(domain).digest('hex')
}

function tokensMatch(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

function parseHelloFrame(line: string, expectedRole: 'backend' | 'dsh'): HostHelloFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.type !== 'viva_host_hello' || parsed.version !== DSH_HOST_PROTOCOL_VERSION) return null
  if (parsed.role !== expectedRole || typeof parsed.token !== 'string' || !parsed.token) return null
  return {
    type: 'viva_host_hello',
    version: DSH_HOST_PROTOCOL_VERSION,
    role: expectedRole,
    token: parsed.token,
  }
}

/**
 * Bidirectional, re-entrant JSON-RPC 2.0 peer over a stream (`net.Socket` or test `Duplex`):
 * - Non-blocking incoming dispatch so nested `DSH -> Backend -> DSH` calls never deadlock.
 * - `'drain'`-aware in-order coalescing for `viva_stream` `delta` notifications (`O(active stream blocks)`),
 *   always flushing coalesced deltas into the FIFO write queue *before* any non-delta control/response frame.
 * - Strict byte bounds on single frames, total pending write buffer, and unterminated inbound lines.
 */
export function createRpcPeer(stream: Duplex, options: RpcPeerOptions = {}) {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
  const maxPendingWriteBytes = options.maxPendingWriteBytes ?? DEFAULT_MAX_PENDING_WRITE_BYTES
  const maxCoalescedDeltaBytes = options.maxCoalescedDeltaBytes ?? DEFAULT_MAX_COALESCED_DELTA_BYTES

  let nextId = 1
  let closed = false
  let closeError: Error | undefined
  let backpressured = false
  let queuedBytes = 0
  let coalescedCount = 0

  const queuedItems: QueuedItem[] = []
  const requestHandlers = new Map<string, RequestHandler>()
  const notificationHandlers = new Map<string, Set<NotificationHandler>>()
  const pendingRequests = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    cleanup: () => void
  }>()

  const decoder = new StringDecoder('utf8')
  let lineChunks: string[] = []
  let lineBytes = 0

  function failAndClose(error?: Error) {
    if (closed) return
    closed = true
    closeError = error
    const reason = error ?? new Error('DSH host IPC connection closed')
    const droppedItems = queuedItems.splice(0, queuedItems.length)
    queuedBytes = 0
    lineChunks = []
    lineBytes = 0
    for (const item of droppedItems) {
      if (item.kind === 'raw' && item.onFlushed) {
        queueMicrotask(() => item.onFlushed?.(reason))
      }
    }
    for (const [, pending] of pendingRequests) {
      pending.cleanup()
      pending.reject(reason)
    }
    pendingRequests.clear()
    try {
      stream.destroy()
    } catch {
      // Ignore destroy errors during teardown.
    }
    options.onClose?.(error)
  }

  function serializeFrame(payload: object): SerializedFrame {
    const line = `${JSON.stringify(payload)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    if (bytes > maxFrameBytes) {
      throw new HostRpcError(HOST_RPC_INVALID_REQUEST, `IPC frame exceeds maxFrameBytes (${bytes} > ${maxFrameBytes})`)
    }
    return { line, bytes }
  }

  function buildDeltaFrame(slot: Pick<QueuedDeltaFrame, 'sessionId' | 'key' | 'index' | 'blockType' | 'text'>): SerializedFrame {
    return serializeFrame({
      jsonrpc: '2.0',
      method: 'session.update',
      params: {
        sessionId: slot.sessionId,
        update: {
          sessionUpdate: 'viva_stream',
          key: slot.key,
          kind: 'delta',
          index: slot.index,
          blockType: slot.blockType,
          text: slot.text,
        },
      },
    })
  }

  function drainOutbound() {
    if (closed || backpressured) return
    while (!closed && !backpressured && queuedItems.length > 0) {
      const next = queuedItems.shift()!
      queuedBytes = Math.max(0, queuedBytes - next.bytes)
      let line: string
      if (next.kind === 'raw') {
        line = next.line
      } else {
        try {
          line = buildDeltaFrame(next).line
        } catch (err) {
          failAndClose(err instanceof Error ? err : new Error(String(err)))
          return
        }
      }
      const ok = next.kind === 'raw' && next.onFlushed
        ? stream.write(line, err => next.onFlushed?.(err ?? null))
        : stream.write(line)
      if (!ok) {
        backpressured = true
        return
      }
    }
  }

  function enqueueSerialized(frame: SerializedFrame, onFlushed?: (error?: Error | null) => void) {
    if (closed) throw closeError ?? new Error('DSH host IPC connection is closed')
    if (!backpressured && queuedItems.length === 0) {
      const ok = onFlushed
        ? stream.write(frame.line, err => onFlushed(err ?? null))
        : stream.write(frame.line)
      if (!ok) backpressured = true
      return
    }
    if (queuedBytes + frame.bytes > maxPendingWriteBytes) {
      const err = new Error(`ERR_IPC_WRITE_BUFFER_EXCEEDED: ${queuedBytes + frame.bytes} > ${maxPendingWriteBytes}`)
      failAndClose(err)
      throw err
    }
    queuedItems.push({ kind: 'raw', line: frame.line, bytes: frame.bytes, ...(onFlushed ? { onFlushed } : {}) })
    queuedBytes += frame.bytes
    drainOutbound()
  }

  function sendNotification(method: string, params?: unknown, onFlushed?: (error?: Error | null) => void): boolean {
    if (closed) {
      if (onFlushed) queueMicrotask(() => onFlushed(closeError ?? new Error('DSH host IPC connection is closed')))
      return false
    }
    if (!onFlushed && isDeltaSessionUpdate(method, params)) {
      const { sessionId, update } = params
      if (!update.text) return true
      const singleFrame = serializeFrame({ jsonrpc: '2.0', method, params })
      if (!backpressured && queuedItems.length === 0) {
        const ok = stream.write(singleFrame.line)
        if (!ok) backpressured = true
        return true
      }
      const tail = queuedItems.at(-1)
      const addedJsonBytes = Buffer.byteLength(JSON.stringify(update.text), 'utf8') - 2
      const coalescedCap = Math.min(maxCoalescedDeltaBytes, maxFrameBytes)
      if (
        tail?.kind === 'delta'
        && tail.sessionId === sessionId
        && tail.key === update.key
        && tail.index === update.index
        && tail.blockType === update.blockType
        && tail.bytes + addedJsonBytes <= coalescedCap
      ) {
        if (queuedBytes + addedJsonBytes > maxPendingWriteBytes) {
          const err = new Error(`ERR_IPC_WRITE_BUFFER_EXCEEDED: ${queuedBytes + addedJsonBytes} > ${maxPendingWriteBytes}`)
          failAndClose(err)
          throw err
        }
        tail.text += update.text
        tail.bytes += addedJsonBytes
        queuedBytes += addedJsonBytes
        coalescedCount += 1
        return true
      }
      if (queuedBytes + singleFrame.bytes > maxPendingWriteBytes) {
        const err = new Error(`ERR_IPC_WRITE_BUFFER_EXCEEDED: ${queuedBytes + singleFrame.bytes} > ${maxPendingWriteBytes}`)
        failAndClose(err)
        throw err
      }
      queuedItems.push({
        kind: 'delta',
        sessionId,
        key: update.key,
        index: update.index,
        blockType: update.blockType,
        text: update.text,
        bytes: singleFrame.bytes,
      })
      queuedBytes += singleFrame.bytes
      drainOutbound()
      return true
    }
    const frame = serializeFrame({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })
    enqueueSerialized(frame, onFlushed)
    return true
  }

  async function dispatchIncomingRequest(id: number, method: string, params: unknown) {
    const handler = requestHandlers.get(method)
    if (!handler) {
      if (!closed) {
        try {
          enqueueSerialized(serializeFrame({
            jsonrpc: '2.0',
            id,
            error: { code: HOST_RPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` },
          }))
        } catch { /* ignore closed write */ }
      }
      return
    }
    try {
      const result = await handler(params)
      if (closed) return
      enqueueSerialized(serializeFrame({ jsonrpc: '2.0', id, result: result ?? {} }))
    } catch (err) {
      if (closed) return
      const code = err instanceof HostRpcError ? err.code : HOST_RPC_INTERNAL_ERROR
      const message = err instanceof Error ? err.message : String(err)
      const data = err instanceof HostRpcError ? err.data : undefined
      try {
        enqueueSerialized(serializeFrame({
          jsonrpc: '2.0',
          id,
          error: { code, message, ...(data !== undefined ? { data } : {}) },
        }))
      } catch { /* ignore closed write */ }
    }
  }

  function handleLine(line: string) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!trimmed) return
    if (Buffer.byteLength(trimmed, 'utf8') > maxFrameBytes) {
      failAndClose(new Error(`ERR_IPC_FRAME_TOO_LARGE: line exceeds ${maxFrameBytes} bytes`))
      return
    }
    let msg: unknown
    try {
      msg = JSON.parse(trimmed)
    } catch (err) {
      failAndClose(new Error(`ERR_IPC_INVALID_JSON: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    if (!isRecord(msg) || msg.jsonrpc !== '2.0') {
      failAndClose(new Error('ERR_IPC_INVALID_JSONRPC_ENVELOPE'))
      return
    }

    const hasId = typeof msg.id === 'number' && Number.isSafeInteger(msg.id)
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0

    if (hasId && !hasMethod) {
      const pending = pendingRequests.get(msg.id as number)
      if (!pending) return
      pendingRequests.delete(msg.id as number)
      pending.cleanup()
      if (isRecord(msg.error)) {
        const code = typeof msg.error.code === 'number' ? msg.error.code : HOST_RPC_INTERNAL_ERROR
        const message = typeof msg.error.message === 'string' ? msg.error.message : 'RPC error'
        pending.reject(new HostRpcError(code, message, msg.error.data))
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    if (hasId && hasMethod) {
      // Never await here: re-entrant handlers may issue nested requests and await responses on this same socket.
      void dispatchIncomingRequest(msg.id as number, msg.method as string, msg.params)
      return
    }

    if (!hasId && hasMethod) {
      const listeners = notificationHandlers.get(msg.method as string)
      if (!listeners) return
      for (const listener of [...listeners]) {
        try {
          listener(msg.params)
        } catch (err) {
          process.stderr.write(`[dsh-ipc] notification listener error (${msg.method}): ${err instanceof Error ? err.message : String(err)}\n`)
        }
      }
      return
    }

    failAndClose(new Error('ERR_IPC_MALFORMED_FRAME'))
  }

  function onData(chunk: Buffer | string) {
    if (closed) return
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    let offset = 0
    while (offset < buf.length && !closed) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl === -1) {
        const remaining = buf.length - offset
        if (lineBytes + remaining > maxFrameBytes) {
          failAndClose(new Error(`ERR_IPC_FRAME_TOO_LARGE: unterminated line exceeds ${maxFrameBytes} bytes`))
          return
        }
        lineBytes += remaining
        const decoded = decoder.write(buf.subarray(offset))
        if (decoded) lineChunks.push(decoded)
        return
      }
      const sliceLen = nl - offset
      if (lineBytes + sliceLen > maxFrameBytes) {
        failAndClose(new Error(`ERR_IPC_FRAME_TOO_LARGE: line exceeds ${maxFrameBytes} bytes`))
        return
      }
      const tail = decoder.write(buf.subarray(offset, nl)) + decoder.end()
      if (tail) lineChunks.push(tail)
      const fullLine = lineChunks.length === 1 ? lineChunks[0]! : lineChunks.join('')
      lineChunks = []
      lineBytes = 0
      offset = nl + 1
      handleLine(fullLine)
    }
  }

  stream.on('data', onData)
  stream.on('drain', () => {
    backpressured = false
    drainOutbound()
  })
  stream.on('error', err => failAndClose(err instanceof Error ? err : new Error(String(err))))
  stream.on('close', () => failAndClose())
  stream.on('end', () => failAndClose())

  return {
    isConnected: () => !closed,
    stats: () => ({
      backpressured,
      queuedFrames: queuedItems.length,
      coalescedSlots: queuedItems.reduce((n, item) => n + (item.kind === 'delta' ? 1 : 0), 0),
      queuedBytes,
      coalescedCount,
    }),
    onRequest(method: string, handler: RequestHandler): () => void {
      requestHandlers.set(method, handler)
      return () => {
        if (requestHandlers.get(method) === handler) requestHandlers.delete(method)
      }
    },
    onNotification(method: string, handler: NotificationHandler): () => void {
      let set = notificationHandlers.get(method)
      if (!set) {
        set = new Set()
        notificationHandlers.set(method, set)
      }
      set.add(handler)
      return () => {
        set?.delete(handler)
        if (set?.size === 0) notificationHandlers.delete(method)
      }
    },
    notify(method: string, params?: unknown, onFlushed?: (error?: Error | null) => void): boolean {
      return sendNotification(method, params, onFlushed)
    },
    request<TResult = unknown>(method: string, params?: unknown, callOptions: RpcCallOptions = {}): Promise<TResult> {
      if (closed) return Promise.reject(closeError ?? new Error('DSH host IPC connection is closed'))
      if (callOptions.signal?.aborted) {
        return Promise.reject(callOptions.signal.reason instanceof Error ? callOptions.signal.reason : new Error('RPC request aborted'))
      }
      const id = nextId++
      let frame: SerializedFrame
      try {
        frame = serializeFrame({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
      return new Promise<TResult>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const onAbort = () => {
          if (!pendingRequests.delete(id)) return
          cleanup()
          reject(callOptions.signal?.reason instanceof Error ? callOptions.signal.reason : new Error(`RPC request aborted: ${method}`))
        }
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer)
          callOptions.signal?.removeEventListener('abort', onAbort)
        }
        if (callOptions.timeoutMs !== undefined && callOptions.timeoutMs > 0) {
          timer = setTimeout(() => {
            if (!pendingRequests.delete(id)) return
            cleanup()
            reject(new Error(`RPC request timed out after ${callOptions.timeoutMs}ms: ${method}`))
          }, callOptions.timeoutMs)
          timer.unref?.()
        }
        callOptions.signal?.addEventListener('abort', onAbort, { once: true })
        pendingRequests.set(id, {
          resolve: value => resolve(value as TResult),
          reject,
          cleanup,
        })
        try {
          enqueueSerialized(frame)
        } catch (err) {
          if (pendingRequests.delete(id)) cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    },
    close(error?: Error): void {
      failAndClose(error)
    },
  }
}

export type RpcPeer = ReturnType<typeof createRpcPeer>
export type LocalIpcServer = Awaited<ReturnType<typeof createLocalIpcServer>>

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700)
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Unsafe IPC socket directory: ${dir}`)
    }
    const uid = process.getuid?.()
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`IPC socket directory is not owned by current uid: ${dir}`)
    }
    if ((stat.mode & 0o777) !== 0o700) {
      throw new Error(`IPC socket directory does not have 0700 permissions: ${dir}`)
    }
  }
}

export function allocateLocalIpcEndpoint({
  preferredDir = null,
  platform = process.platform,
  maxUnixBytes = MAX_UNIX_SOCKET_BYTES,
}: {
  preferredDir?: string | null
  platform?: string
  maxUnixBytes?: number
} = {}): { endpoint: string, cleanup: () => void } {
  if (platform === 'win32') {
    return {
      endpoint: `\\\\.\\pipe\\viva-dsh-${process.pid}-${randomUUID()}`,
      cleanup: () => {},
    }
  }

  const tag = randomBytes(6).toString('hex')
  if (preferredDir) {
    const candidateDir = path.resolve(preferredDir)
    const candidateSock = path.join(candidateDir, `h-${tag}.sock`)
    if (Buffer.byteLength(candidateSock, 'utf8') <= maxUnixBytes) {
      ensurePrivateDir(candidateDir)
      return {
        endpoint: candidateSock,
        cleanup: () => {
          try { fs.rmSync(candidateSock, { force: true }) } catch { /* ignore */ }
        },
      }
    }
  }

  for (const root of [os.tmpdir(), '/tmp']) {
    if (!fs.existsSync(root)) continue
    const probeCandidate = path.join(root, 'vh-xxxxxx', 's.sock')
    if (Buffer.byteLength(probeCandidate, 'utf8') > maxUnixBytes) continue
    const tempDir = fs.mkdtempSync(path.join(root, 'vh-'))
    ensurePrivateDir(tempDir)
    const sockPath = path.join(tempDir, 's.sock')
    if (Buffer.byteLength(sockPath, 'utf8') <= maxUnixBytes) {
      return {
        endpoint: sockPath,
        cleanup: () => {
          try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
        },
      }
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }

  throw new Error(`Unable to allocate a Unix domain socket path within ${maxUnixBytes} UTF-8 bytes`)
}

function readFirstLine(
  socket: net.Socket,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ line: string, remainder: Buffer }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let total = 0

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('end', onClose)
      fn()
    }
    const onError = (err: Error) => finish(() => reject(err))
    const onClose = () => finish(() => reject(new Error('Socket closed during handshake')))
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      const nl = buf.indexOf(0x0a)
      if (nl === -1) {
        total += buf.length
        if (total > maxBytes) {
          finish(() => reject(new Error('Handshake frame exceeded byte limit')))
          return
        }
        chunks.push(buf)
        return
      }
      const head = buf.subarray(0, nl)
      if (total + head.length > maxBytes) {
        finish(() => reject(new Error('Handshake frame exceeded byte limit')))
        return
      }
      chunks.push(head)
      const line = Buffer.concat(chunks).toString('utf8')
      const remainder = buf.subarray(nl + 1)
      socket.pause()
      finish(() => resolve({ line, remainder }))
    }

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Handshake timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    timer.unref?.()

    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.on('end', onClose)
  })
}

export async function createLocalIpcServer({
  preferredDir = null,
  platform = process.platform,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  peerOptions = {},
  onPeer,
}: {
  preferredDir?: string | null
  platform?: string
  handshakeTimeoutMs?: number
  peerOptions?: RpcPeerOptions
  onPeer?: (peer: RpcPeer) => void
} = {}) {
  const allocated = allocateLocalIpcEndpoint({ preferredDir, platform })
  const token = randomBytes(32).toString('hex')
  const expectedClientProof = deriveHandshakeProof(token, 'dsh')
  const serverProof = deriveHandshakeProof(token, 'backend')

  let closed = false
  let acceptedPeer: RpcPeer | null = null
  let resolvePeer!: (peer: RpcPeer) => void
  let rejectPeer!: (error: Error) => void
  const connectedPromise = new Promise<RpcPeer>((resolve, reject) => {
    resolvePeer = resolve
    rejectPeer = reject
  })
  // Prevent unhandled rejection if closed before waitForPeer is awaited.
  void connectedPromise.catch(() => {})

  const server = net.createServer(socket => {
    if (closed || acceptedPeer !== null) {
      socket.destroy()
      return
    }
    socket.setNoDelay?.(true)
    void (async () => {
      try {
        const { line, remainder } = await readFirstLine(socket, handshakeTimeoutMs, 4096)
        if (closed || acceptedPeer !== null) {
          socket.destroy()
          return
        }
        const hello = parseHelloFrame(line, 'dsh')
        if (!hello || !tokensMatch(hello.token, expectedClientProof)) {
          socket.destroy()
          return
        }
        const ackFrame: HostHelloFrame = {
          type: 'viva_host_hello',
          version: DSH_HOST_PROTOCOL_VERSION,
          role: 'backend',
          token: serverProof,
        }
        socket.write(`${JSON.stringify(ackFrame)}\n`)
        const peer = createRpcPeer(socket, peerOptions)
        acceptedPeer = peer
        onPeer?.(peer)
        if (remainder.length > 0) socket.unshift(remainder)
        socket.resume()
        resolvePeer(peer)
      } catch {
        socket.destroy()
      }
    })()
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(allocated.endpoint, () => {
        server.off('error', reject)
        if (platform !== 'win32') {
          try { fs.chmodSync(allocated.endpoint, 0o600) } catch { /* ignore */ }
        }
        resolve()
      })
    })
  } catch (err) {
    allocated.cleanup()
    throw err
  }

  async function close() {
    if (closed) return
    closed = true
    acceptedPeer?.close()
    rejectPeer(new Error('Local IPC server closed before peer connected'))
    await new Promise<void>(resolve => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
    allocated.cleanup()
  }

  return {
    endpoint: allocated.endpoint,
    token,
    waitForPeer(timeoutMs = handshakeTimeoutMs): Promise<RpcPeer> {
      if (acceptedPeer) return Promise.resolve(acceptedPeer)
      if (closed) return Promise.reject(new Error('Local IPC server is closed'))
      return new Promise<RpcPeer>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for DSH host IPC connection after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
        connectedPromise.then(
          peer => { clearTimeout(timer); resolve(peer) },
          err => { clearTimeout(timer); reject(err) },
        )
      })
    },
    close,
  }
}

export async function connectLocalIpcClient({
  endpoint,
  token,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
  peerOptions = {},
  onPeer,
}: {
  endpoint: string
  token: string
  handshakeTimeoutMs?: number
  peerOptions?: RpcPeerOptions
  onPeer?: (peer: RpcPeer) => void
}): Promise<RpcPeer> {
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const client = net.createConnection(endpoint)
    const timer = setTimeout(() => {
      client.destroy()
      reject(new Error(`Timed out connecting to DSH host IPC endpoint after ${handshakeTimeoutMs}ms`))
    }, handshakeTimeoutMs)
    timer.unref?.()
    const onError = (err: Error) => {
      clearTimeout(timer)
      reject(err)
    }
    client.once('error', onError)
    client.once('connect', () => {
      clearTimeout(timer)
      client.off('error', onError)
      client.setNoDelay?.(true)
      resolve(client)
    })
  })

  try {
    const hello: HostHelloFrame = {
      type: 'viva_host_hello',
      version: DSH_HOST_PROTOCOL_VERSION,
      role: 'dsh',
      token: deriveHandshakeProof(token, 'dsh'),
    }
    socket.write(`${JSON.stringify(hello)}\n`)
    const { line, remainder } = await readFirstLine(socket, handshakeTimeoutMs, 4096)
    const ack = parseHelloFrame(line, 'backend')
    const expectedAck = deriveHandshakeProof(token, 'backend')
    if (!ack || !tokensMatch(ack.token, expectedAck)) {
      throw new Error('Mutual DSH host IPC authentication failed')
    }
    const peer = createRpcPeer(socket, peerOptions)
    onPeer?.(peer)
    if (remainder.length > 0) socket.unshift(remainder)
    socket.resume()
    return peer
  } catch (err) {
    socket.destroy()
    throw err
  }
}
