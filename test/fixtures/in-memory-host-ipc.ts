import { EventEmitter } from 'node:events'
import { Duplex, PassThrough } from 'node:stream'
import { createRpcPeer, type LocalIpcServer, type RpcPeer } from '../../src/shared/node/dsh-ipc-transport.ts'

export interface FakeHostChild extends EventEmitter {
  readonly stderr: PassThrough
  readonly sentMessages: unknown[]
  pid: number
  connected: boolean
  killed: boolean
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  readonly signals: Array<NodeJS.Signals | number | undefined>
  send: (message: unknown, callback?: (err: Error | null) => void) => boolean
  disconnect: () => void
  kill: (signal?: NodeJS.Signals | number) => boolean
  exit: (code: number | null, signal?: NodeJS.Signals | null) => void
}

export function createInMemoryHostIpc(): {
  readonly ipcFactory: (options?: { onPeer?: (peer: RpcPeer) => void }) => Promise<LocalIpcServer>
  readonly backendPeer: RpcPeer
  readonly hostPeer: RpcPeer
  readonly closePair: () => void
} {
  let closed = false
  const a: Duplex = new Duplex({
    read() {},
    write(chunk, _enc, cb) { b.push(chunk); cb() },
    final(cb) { b.push(null); cb() },
  })
  const b: Duplex = new Duplex({
    read() {},
    write(chunk, _enc, cb) { a.push(chunk); cb() },
    final(cb) { a.push(null); cb() },
  })
  const backendPeer = createRpcPeer(a)
  const hostPeer = createRpcPeer(b)
  const closePair = () => {
    if (closed) return
    closed = true
    backendPeer.close()
    hostPeer.close()
  }
  return {
    backendPeer,
    hostPeer,
    closePair,
    ipcFactory: async options => {
      options?.onPeer?.(backendPeer)
      return {
        endpoint: '/in-memory/host.sock',
        token: '0'.repeat(64),
        waitForPeer: async () => backendPeer,
        close: async () => { closePair() },
      }
    },
  }
}

export function createFakeHostChild({ pid = 4321 }: { pid?: number } = {}): FakeHostChild {
  const emitter = new EventEmitter()
  const stderr = new PassThrough()
  const sentMessages: unknown[] = []
  const signals: Array<NodeJS.Signals | number | undefined> = []
  const child = Object.assign(emitter, {
    stderr,
    sentMessages,
    pid,
    connected: true,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    signals,
    send(message: unknown, callback?: (err: Error | null) => void) {
      sentMessages.push(message)
      callback?.(null)
      return true
    },
    disconnect() {
      child.connected = false
      child.emit('disconnect')
    },
    kill(signal?: NodeJS.Signals | number) {
      child.killed = true
      signals.push(signal)
      return true
    },
    exit(code: number | null, signal: NodeJS.Signals | null = null) {
      child.connected = false
      child.exitCode = code
      child.signalCode = signal
      child.emit('exit', code, signal)
    },
  })
  return child
}
