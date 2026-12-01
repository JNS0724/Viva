/**
 * Process-private in-memory handoff for the one-shot `node:net` capability bootstrap (`endpoint` + `token`).
 *
 * When Viva spawns `dsh-entry.ts`, `viva_launch` delivers both `pnpm` and `hostIpc` before `runCli()` starts,
 * stashing `hostIpc` here so neither `process.argv`, `process.env`, nor disk ever carries the capability token.
 * When tests spawn `dsh/lib/bin.js` directly without `dsh-entry.ts`, `awaitHostBootstrap` requests the one-shot
 * bootstrap over the inherited parent IPC pipe before mounting the socket client.
 */

export const HOST_BOOTSTRAP_REQUEST_TYPE = 'viva_host_bootstrap_request'
export const HOST_BOOTSTRAP_REPLY_TYPE = 'viva_host_bootstrap'

export interface HostIpcBootstrap {
  readonly endpoint: string
  readonly token: string
}

const BOOTSTRAP_SLOT = Symbol.for('viva.dsh.hostBootstrap')

type GlobalWithSlot = typeof globalThis & {
  [BOOTSTRAP_SLOT]?: HostIpcBootstrap
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isHostBootstrapRequest(value: unknown): boolean {
  return isRecord(value) && value.type === HOST_BOOTSTRAP_REQUEST_TYPE
}

export function parseHostIpcBootstrap(value: unknown): HostIpcBootstrap | undefined {
  if (!isRecord(value)) return undefined
  const candidate = value.type === HOST_BOOTSTRAP_REPLY_TYPE
    ? value
    : (value.type === 'viva_launch' && isRecord(value.hostIpc) ? value.hostIpc : value)
  if (!isRecord(candidate)) return undefined
  const { endpoint, token } = candidate
  if (typeof endpoint !== 'string' || !endpoint || typeof token !== 'string' || token.length < 32) return undefined
  return { endpoint, token }
}

export function stashHostBootstrap(bootstrap: HostIpcBootstrap): void {
  ;(globalThis as GlobalWithSlot)[BOOTSTRAP_SLOT] = Object.freeze({
    endpoint: bootstrap.endpoint,
    token: bootstrap.token,
  })
}

export function takeHostBootstrap(): HostIpcBootstrap | undefined {
  const slot = globalThis as GlobalWithSlot
  const current = slot[BOOTSTRAP_SLOT]
  delete slot[BOOTSTRAP_SLOT]
  return current
}

export function awaitHostBootstrap(port: NodeJS.Process = process, timeoutMs = 10_000): Promise<HostIpcBootstrap | undefined> {
  const stashed = takeHostBootstrap()
  if (stashed) return Promise.resolve(stashed)
  if (typeof port.send !== 'function') return Promise.resolve(undefined)
  return new Promise(resolve => {
    let settled = false
    const done = (result: HostIpcBootstrap | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      port.off('message', onMessage)
      resolve(result)
    }
    const onMessage = (message: unknown) => {
      const parsed = parseHostIpcBootstrap(message)
      if (parsed) done(parsed)
    }
    const timer = setTimeout(() => done(undefined), timeoutMs)
    port.on('message', onMessage)
    try {
      port.send?.({ type: HOST_BOOTSTRAP_REQUEST_TYPE })
    } catch {
      done(undefined)
    }
  })
}
