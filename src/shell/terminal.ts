import { createRequire } from 'node:module'
import path from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { IPty } from 'node-pty'
import type { IpcRegistry } from '../shared/ipc-contract.ts'
import type { TerminalEvent } from '../shared/terminal.ts'

export function shellOptions(platform: NodeJS.Platform, source: NodeJS.ProcessEnv) {
  const env = Object.fromEntries(Object.entries(source).filter(([key, value]) =>
    value !== undefined && !/^(?:ELECTRON_|VIVA_|DSH_|NODE_OPTIONS$|NODE_CHANNEL_FD$|NODE_INSPECT_RESUME_ON_START$|PWD$|OLDPWD$)/i.test(key)))
  const windows = platform === 'win32'
  const file = windows
    ? path.win32.join(source.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : source.SHELL?.startsWith('/') ? source.SHELL : platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
  return { file, args: windows ? ['-NoLogo'] : platform === 'darwin' ? ['-l'] : [],
    env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' } }
}

function start(cwd: string, cols: number, rows: number) {
  // The Windows ConPTY worker needs a real script path. after-pack unpacks the native package.
  const require = createRequire(import.meta.url)
  const entry = require.resolve('node-pty')
  const pty: typeof import('node-pty') = require(process.platform === 'win32'
    ? entry.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1') : entry)
  const { file, args, env } = shellOptions(process.platform, process.env)
  return pty.spawn(file, args, { cwd, cols, rows, env, name: 'xterm-256color' })
}

/** Only the trusted main frame controls local PTYs. Reserve before awaiting the workspace
 * so closing a tab or reloading the window also cancels a pending launch. */
export function registerTerminal(ipcMain: IpcRegistry, main: () => BrowserWindow | null, trusted: string,
  workspace: () => Promise<string>, spawn = start) {
  const sessions = new Map<number, ReturnType<typeof reserve>>()
  function reserve(win: BrowserWindow, id: number) {
    const host = win.webContents
    let pty: IPty | undefined
    let pending = 0
    const live = () => sessions.get(id) === session
    function send(event: TerminalEvent) {
      if (live() && !host.isDestroyed()) host.send('terminal:event', event)
    }
    function navigate(event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) {
      if (event.isMainFrame && !event.isSameDocument) close()
    }
    function close() {
      if (!live()) return
      sessions.delete(id)
      win.off('closed', close)
      host.off('render-process-gone', close)
      host.off('did-start-navigation', navigate)
      try { pty?.kill() } catch { /* The shell may have exited already. */ }
    }
    win.on('closed', close)
    host.on('render-process-gone', close)
    host.on('did-start-navigation', navigate)
    const session = {
      win, close,
      async open(cwd: string, cols: number, rows: number) {
        try {
          if (await workspace() !== cwd || !live() || !path.isAbsolute(cwd)) { close(); return false }
          const child = pty = spawn(cwd, cols, rows)
          child.onData(data => {
            if (!live()) return
            // Pause a fast producer until xterm has parsed the outstanding output.
            pending += data.length
            if (pending >= 131072) child.pause()
            send({ id, data })
          })
          child.onExit(({ exitCode }) => {
            send({ id, exitCode })
            pty = undefined
            close()
          })
          return true
        } catch { close(); return false }
      },
      get child() { return pty },
      ack(length: number) {
        const paused = pending >= 131072
        pending = Math.max(0, pending - length)
        if (paused && pending < 131072) pty?.resume()
      },
    }
    sessions.set(id, session)
    return session
  }
  ipcMain.handle('terminal:command', (event: IpcMainInvokeEvent, id, command) => {
    const win = main(), frame = event.senderFrame
    if (!win || win.isDestroyed() || win.webContents !== event.sender || !frame ||
      frame !== event.sender.mainFrame || frame.url !== trusted) return false
    const session = sessions.get(id)
    if (command.action === 'open') {
      if (session || sessions.size >= 10 || !win.isVisible() || win.isMinimized()) return false
      return reserve(win, id).open(command.cwd, command.cols, command.rows)
    }
    if (!session || session.win !== win) return false
    if (command.action === 'close') { session.close(); return true }
    if (!session.child) return false
    try {
      if (command.action === 'write') session.child.write(command.data)
      else if (command.action === 'resize') session.child.resize(command.cols, command.rows)
      else session.ack(command.length)
      return true
    } catch { session.close(); return false }
  })
}
