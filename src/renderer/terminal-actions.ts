import { localeRevision } from '../shared/i18n/locale.ts'
import type { TerminalEvent } from '../shared/terminal.ts'
import { tabReaders } from './tabs-state.ts'
import { terminalView } from './view/terminal.ts'

/** One emulator per open terminal tab. Only the id travels through the conversation reducer. */
export function createTerminalActions({ api, getState, dispatch, leaveReader }: Pick<ActionDeps, 'api' | 'getState' | 'dispatch'> & {
  leaveReader: () => void
}) {
  let serial = 0
  const sessions = new Map<number, ReturnType<typeof create>>()
  function create(id: number, cwd: string) {
    const view = terminalView(cwd, () => { if (getState().files.terminal === id) openTerminal() })
    let locale = localeRevision()
    let started = false, running = false, ended = false
    let term: import('@xterm/xterm').Terminal | undefined
    const command = (cmd: Args<'terminal:command'>[1]) => api.terminalCommand(id, cmd).catch(() => false)
    function end(code: number | 'failed') {
      if (ended) return
      ended = true
      if (started && code === 'failed') void command({ action: 'close' })
      view.render(code)
    }
    function send(cmd: Args<'terminal:command'>[1]) {
      void command(cmd).then(ok => { if (!ok && cmd.action !== 'ack') end('failed') })
    }
    async function launch() {
      try {
        const { mountTerminal } = await import('./view/terminal-emulator.ts')
        if (ended) return
        term = view.mount(mountTerminal, data => {
          if (!running || ended) return
          for (let i = 0; i < data.length;) {
            let end = i + 32768
            // Keep a UTF-16 surrogate pair together when splitting a large paste.
            if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--
            send({ action: 'write', data: data.slice(i, end) })
            i = end
          }
        }, (cols, rows) => { if (running && !ended) send({ action: 'resize', cols, rows }) })
        const { cols, rows } = term
        started = true
        const ok = await command({ action: 'open', cwd, cols, rows })
        if (ended) return
        if (!ok) return end('failed')
        running = true
        if (cols !== term.cols || rows !== term.rows) send({ action: 'resize', cols: term.cols, rows: term.rows })
        view.render('running')
        view.focus()
      } catch { end('failed') }
    }
    view.render()
    void launch()
    return {
      panel() {
        if (locale !== localeRevision()) { locale = localeRevision(); view.render() }
        if (!view.panel.isConnected) queueMicrotask(view.focus)
        return view.panel
      },
      receive(event: TerminalEvent) {
        if (ended) return
        if ('exitCode' in event) return end(event.exitCode)
        term?.write(event.data, () => { if (!ended) send({ action: 'ack', length: event.data.length }) })
      },
      close() {
        if (started && !ended) void command({ action: 'close' })
        ended = true
        view.dispose()
      },
    }
  }
  function openTerminal() {
    leaveReader()
    dispatch({ type: 'terminal_open', id: ++serial })
  }
  return {
    openTerminal,
    terminalPanel(id: number) {
      let session = sessions.get(id)
      if (!session) {
        session = create(id, getState().info.cwd)
        sessions.set(id, session)
      }
      return session.panel()
    },
    receive(event: TerminalEvent) { sessions.get(event.id)?.receive(event) },
    sync(next: State) {
      if (!sessions.size) return
      const keep = new Set(tabReaders(next).map(tab => tab.reader.terminal))
      for (const [id, session] of sessions) if (!keep.has(id)) {
        sessions.delete(id)
        session.close()
      }
    },
  }
}
