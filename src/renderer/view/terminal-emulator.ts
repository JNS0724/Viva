// The build copies these ESM assets. Both packages publish types only at their roots.
// @ts-expect-error declarations are at @xterm/xterm
import { Terminal as XTerm } from '../../../node_modules/@xterm/xterm/lib/xterm.mjs'
// @ts-expect-error declarations are at @xterm/addon-fit
import { FitAddon as XFit } from '../../../node_modules/@xterm/addon-fit/lib/addon-fit.mjs'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { h } from './dom.ts'
import { queueLayout } from './reconcile.ts'

/** xterm writes its palette and cell metrics into style nodes. Keep them detached
 * and use constructed sheets for the generated rules under Viva's strict CSP. */
function terminalStyles(host: HTMLElement) {
  const sheets = new Map<HTMLStyleElement, CSSStyleSheet>()
  const update = (node: HTMLStyleElement) => sheets.get(node)?.replaceSync(node.textContent ?? '')
  const changes = new MutationObserver(records => {
    for (const record of records) update(record.target as HTMLStyleElement)
  })
  for (const node of host.querySelectorAll('style')) {
    node.remove()
    const sheet = new CSSStyleSheet()
    sheets.set(node, sheet)
    update(node)
    document.adoptedStyleSheets.push(sheet)
    changes.observe(node, { childList: true })
  }
  return () => {
    changes.disconnect()
    const owned = new Set(sheets.values())
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => !owned.has(sheet))
  }
}

export function mountTerminal(container: HTMLElement, input: (data: string) => void, resize: (cols: number, rows: number) => void) {
  const css = getComputedStyle(document.documentElement)
  const token = (key: string) => css.getPropertyValue('--' + key).trim()
  const palette = () => ({ foreground: token('ink'), background: token('drawer-bg'), cursor: token('accent'),
    cursorAccent: token('bg'), selectionBackground: token('line-2') })
  const term: Terminal = new XTerm({ fontFamily: token('font-mono'), fontSize: 13, lineHeight: 1.25, theme: palette(),
    cursorBlink: true, scrollback: 3000, minimumContrastRatio: 4.5, linkHandler: { activate() {} } })
  const fit: FitAddon = new XFit()
  term.loadAddon(fit)
  const host = h('div', { class: 'terminal-host' })
  term.open(host)
  const releaseStyles = terminalStyles(host)
  container.append(host)
  const theme = new MutationObserver(() => { term.options.theme = palette() })
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  term.onData(input)
  term.onResize(size => resize(size.cols, size.rows))
  host.addEventListener('keydown', event => event.stopPropagation())
  term.attachCustomKeyEventHandler(event => {
    if (event.isComposing || event.keyCode === 229) return true
    if (event.ctrlKey && event.key.toLowerCase() === 'c' && term.hasSelection()) return false
    return true
  })
  let disposed = false
  const measure = () => queueLayout(host, () => {
    if (disposed || !host.isConnected || !host.clientWidth || !host.clientHeight) return
    const size = fit.proposeDimensions()
    if (size && Number.isFinite(size.cols) && Number.isFinite(size.rows)) return () => {
      if (!disposed) term.resize(Math.min(size.cols, 1000), Math.min(size.rows, 500))
    }
  })
  const sizes = new ResizeObserver(measure)
  sizes.observe(container)
  void document.fonts.ready.then(measure)
  return { term, measure, dispose() {
    disposed = true
    sizes.disconnect()
    theme.disconnect()
    releaseStyles()
    term.dispose()
  } }
}
