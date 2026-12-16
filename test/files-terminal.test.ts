import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import type { IPty } from 'node-pty'
import { argsProblem, checkedIpc, type RawIpc } from '../src/shared/ipc-contract.ts'
import { registerTerminal, shellOptions } from '../src/shell/terminal.ts'

const cwd = process.cwd()
const open = { action: 'open', cols: 80, rows: 24, cwd }

test('terminal uses a platform shell and excludes app state from its environment', () => {
  const win = shellOptions('win32', { SystemRoot: 'D:\\Windows', Path: 'tools', VIVA_HOME: 'home',
    ELECTRON_RUN_AS_NODE: '1', DSH_TOKEN: 'internal', NODE_OPTIONS: '--inspect', PWD: 'old' })
  assert.equal(win.file, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(win.env, { SystemRoot: 'D:\\Windows', Path: 'tools', TERM: 'xterm-256color', COLORTERM: 'truecolor' })
  assert.equal(shellOptions('darwin', {}).file, '/bin/zsh')
  assert.deepEqual(shellOptions('darwin', { SHELL: '/bin/bash' }).args, ['-l'])
  assert.equal(shellOptions('linux', { SHELL: '/bin/bash' }).file, '/bin/bash')
  assert.equal(shellOptions('linux', { SHELL: 'local' }).file, '/bin/sh')
})

test('terminal command schema limits dimensions, input and launch parameters', () => {
  for (const command of [{ ...open, file: 'custom' }, { ...open, cols: 1001 }, { action: 'resize', rows: 0, cols: 80 },
    { action: 'write', data: 'x'.repeat(65537) }, { action: 'ack', length: -1 }]) {
    assert.ok(argsProblem('terminal:command', [1, command]))
  }
})

function fixture() {
  let listener!: Parameters<RawIpc['handle']>[1]
  const ipc = checkedIpc({ handle(channel, fn) { assert.equal(channel, 'terminal:command'); listener = fn }, on() {} })
  const frame = { url: 'file:///index.html' }
  const events: unknown[] = [], calls: string[] = []
  const host = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false,
    send(channel: string, value: unknown) { assert.equal(channel, 'terminal:event'); events.push(value) } })
  const win = Object.assign(new EventEmitter(), { webContents: host, isDestroyed: () => false,
    isVisible: () => true, isMinimized: () => false })
  const child = new EventEmitter()
  registerTerminal(ipc, () => win as unknown as BrowserWindow, frame.url, async () => cwd, () => {
    calls.push('spawn')
    return {
      onData: (fn: (value: string) => void) => child.on('data', fn), onExit: (fn: (value: { exitCode: number }) => void) => child.on('exit', fn),
      pause: () => calls.push('pause'), resume: () => calls.push('resume'), kill: () => calls.push('kill'),
      write: (data: string) => calls.push(String(data)), resize: (cols: number, rows: number) => calls.push([cols, rows].join('x')),
    } as unknown as IPty
  })
  const send = (cmd: unknown, senderFrame = frame) => listener({ sender: host, senderFrame }, 1, cmd)
  return { send, frame, host, child, win, events, calls }
}

test('open checks the main frame and current workspace, and close cancels a pending launch', async () => {
  const { send, calls, frame, host } = fixture()
  assert.equal(await send(open, { ...frame }), false)
  assert.equal(await send({ ...open, cwd: cwd + '-other' }), false)
  const pending = send(open)
  assert.equal(await send({ action: 'close' }), true)
  assert.equal(await pending, false)
  assert.deepEqual(calls, [])
  assert.equal(host.listenerCount('did-start-navigation'), 0)
})

test('terminal pauses until output is acknowledged and drops late data after exit', async () => {
  const { send, calls, child, events } = fixture()
  assert.equal(await send(open), true)
  assert.equal(await send(open), false)
  await send({ action: 'write', data: 'pwd' })
  await send({ action: 'resize', cols: 120, rows: 36 })
  const data = 'a'.repeat(131072)
  child.emit('data', data)
  assert.deepEqual(calls, ['spawn', 'pwd', '120x36', 'pause'])
  await send({ action: 'ack', length: data.length })
  assert.equal(calls.at(-1), 'resume')
  child.emit('exit', { exitCode: 7 })
  child.emit('data', 'late')
  assert.deepEqual(events, [{ id: 1, data }, { id: 1, exitCode: 7 }])
  assert.equal(await send({ action: 'write', data: 'late' }), false)
})

test('terminal closes once on tab close, reload, renderer loss or window close', async () => {
  for (const reason of ['tab', 'reload', 'gone', 'window']) {
    const { send, host, win, calls } = fixture()
    await send(open)
    host.emit('did-start-navigation', { isMainFrame: false })
    host.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    assert.deepEqual(calls, ['spawn'])
    if (reason === 'tab') await send({ action: 'close' })
    if (reason === 'reload') host.emit('did-start-navigation', { isMainFrame: true })
    if (reason === 'gone') host.emit('render-process-gone')
    if (reason === 'window') win.emit('closed')
    assert.deepEqual(calls, ['spawn', 'kill'])
    assert.equal(await send({ action: 'close' }), false)
    assert.equal(win.listenerCount('closed'), 0)
  }
})
