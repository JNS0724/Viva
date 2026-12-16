import { t } from '../../shared/i18n/translate.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import type { mountTerminal } from './terminal-emulator.ts'

type Emulator = ReturnType<typeof mountTerminal>
type Status = 'starting' | 'running' | 'failed' | number

export function terminalView(cwd: string, restart: () => void) {
  let emulator: Emulator | undefined
  let status: Status = 'starting'
  const path = h('span', { class: 'file-name mono', text: cwd.split(/[\\/]/).at(-1) || cwd })
  const clear = h('button', { type: 'button', class: 'icon-btn', onClick: () => {
    emulator?.term.clear()
    emulator?.term.focus()
  } }, icon('clear', 16))
  const screen = h('div', { class: 'terminal-screen' })
  const message = h('span', { role: 'status' })
  const retry = h('button', { type: 'button', class: 'btn btn-outline btn-small', onClick: restart })
  const notice = h('div', { class: 'browse-bar terminal-notice' }, message, retry)
  const panel = h('div', { class: 'terminal-panel' },
    h('div', { class: 'browse-bar terminal-bar' }, icon('folder', 16), path, clear), screen, notice)
  function render(next: Status = status) {
    status = next
    clear.title = t('terminal.clear')
    clear.setAttribute('aria-label', clear.title)
    clear.disabled = !emulator
    path.title = t('terminal.cwd', { path: cwd })
    notice.hidden = status === 'running'
    message.textContent = typeof status === 'number' ? t('terminal.exited', { code: status })
      : status === 'starting' ? t('terminal.starting') : status === 'failed' ? t('terminal.failed') : ''
    retry.hidden = status === 'starting'
    retry.textContent = t('terminal.restart')
    if (emulator) {
      emulator.term.options.disableStdin = status !== 'running'
      emulator.term.textarea?.setAttribute('aria-label', t('tabs.terminal'))
    }
  }
  function focus() {
    if (panel.isConnected && status === 'running') {
      emulator?.measure()
      // Do not steal focus if the user moved to the composer during shell startup.
      const active = document.activeElement
      if (active === document.body || active?.closest('#drawer, #toggle-drawer')) emulator?.term.focus()
    }
  }
  return { panel, render, focus, mount(mount: typeof mountTerminal, input: (data: string) => void, resize: (cols: number, rows: number) => void) {
    emulator = mount(screen, input, resize)
    return emulator.term
  }, dispose() { emulator?.dispose() } }
}
