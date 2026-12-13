import { addressCandidate } from '../../shared/browser.ts'
import type { BrowserPage, BrowserRect } from '../../shared/browser.ts'
import { t } from '../../shared/i18n/translate.ts'
import { localeRevision } from '../../shared/i18n/locale.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { queueLayout } from './reconcile.ts'

export function choosePage(pages: BrowserPage[]): Promise<number | null> {
  const title = t('web.choose')
  const dialog = h('dialog', { class: 'web-choose', 'aria-label': title }, h('strong', { text: title }), h('p', { text: t('web.loss') }),
    pages.map(page => h('button', { type: 'button', class: 'btn btn-outline', title: page.href,
      text: new URL(page.href).host + new URL(page.href).pathname + ' · ' + (page.title || page.href), onClick: () => dialog.close(String(page.id)) })),
    h('button', { type: 'button', autofocus: true, class: 'btn', text: t('extensions.cancel'), onClick: () => dialog.close() }))
  document.body.append(dialog)
  return new Promise(resolve => {
    dialog.onclose = () => { dialog.remove(); resolve(Number(dialog.returnValue) || null) }
    dialog.showModal()
  })
}

export function findWeb(root: HTMLElement) {
  const options = root.querySelector<HTMLElement>('.web-options')
  if (!options) return
  if (options.hidden) root.querySelector<HTMLButtonElement>('[data-web-more]')?.click()
  const field = options.querySelector('input')
  field?.focus()
  field?.select()
}

function controls(handlers: Handlers, id: number) {
  const cmd = handlers.browserCommand
  const tool = (name: string, glyph: Parameters<typeof icon>[0], onClick: () => void) =>
    h('button', { type: 'button', class: 'icon-btn', title: name, 'aria-label': name, onClick }, icon(glyph, 16))
  const action = (name: string, onClick: () => void) => h('button', { type: 'button', class: 'btn btn-outline btn-small', text: name, onClick })
  let committed = ''
  let destination = ''
  const address = h('input', { class: 'browse-search web-address', 'aria-label': t('web.address'), dir: 'ltr', maxlength: 4000 })
  const display = () => { address.value = addressCandidate(committed) ? new URL(committed).host : committed }
  address.onfocus = () => { address.value = committed; address.select() }
  address.onblur = display
  address.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.stopPropagation(); address.blur() }
    if (event.key !== 'Enter') return
    const href = addressCandidate(address.value)
    if (!href) return handlers.inputProblem(t('web.invalid'))
    address.blur()
    cmd({ action: 'navigate', href })
  }
  const back = tool(t('browse.back'), 'back', () => handlers.browseTravel(-1))
  const forward = tool(t('browse.forward'), 'forward', () => handlers.browseTravel(1))
  const refresh = tool(t('web.reload'), 'refresh', () => cmd({ action: 'reload' }))
  const stop = tool(t('web.stop'), 'stop', () => cmd({ action: 'stop' }))
  const external = tool(t('browse.external'), 'external', () => handlers.externalLink(destination))
  const find = h('input', { class: 'browse-search', type: 'search', placeholder: t('web.find'), maxlength: 512, 'aria-label': t('web.find') })
  find.oninput = () => cmd({ action: 'find', text: find.value, next: false })
  find.onkeydown = event => {
    if (!event.isComposing && event.keyCode !== 229 && event.key === 'Enter' && find.value)
      cmd({ action: 'find', text: find.value, next: true })
  }
  const zoom = action('100%', () => cmd({ action: 'reset' }))
  zoom.title = t('web.reset')
  const minus = action('−', () => cmd({ action: 'out' }))
  const plus = action('+', () => cmd({ action: 'in' }))
  minus.setAttribute('aria-label', t('web.out'))
  plus.setAttribute('aria-label', t('web.in'))
  const quote = action(t('web.quote'), handlers.quoteWeb)
  quote.title = t('web.quoteHelp')
  const tools = h('div', { class: 'web-options', hidden: true },
    h('div', { class: 'browse-bar' }, find, minus, zoom, plus),
    h('div', { class: 'browse-bar' }, action(t('browse.copy'), () => handlers.copyAddress(destination)), external),
    h('small', { text: t('web.switch') }))
  const more = tool(t('web.more'), 'more', () => {
    tools.hidden = !tools.hidden
    more.setAttribute('aria-expanded', String(!tools.hidden))
  })
  more.dataset.webMore = ''
  more.setAttribute('aria-expanded', 'false')
  const bar = h('div', { class: 'browse-bar' }, back, forward, refresh, stop, address, quote, more)
  const pending = h('span', { class: 'file-name', dir: 'ltr' })
  const prompt = h('div', { class: 'browse-bar' }, pending,
    action(t('web.here'), () => cmd({ action: 'accept', href: pending.title })),
    tool(t('web.dismiss'), 'close', () => cmd({ action: 'dismiss' })))
  const status = h('p', { class: 'form-error', role: 'status' })
  const area = h('div', { class: 'web-surface', 'data-web': id })
  return { id, locale: localeRevision(), update(page: BrowserPage, tabs: State['tabs']) {
    committed = page.href
    destination = page.failedTarget ?? committed
    address.title = committed
    if (document.activeElement !== address) display()
    address.disabled = !!page.error
    find.disabled = minus.disabled = plus.disabled = zoom.disabled = !!page.error
    back.disabled = !page.back && !tabs.back.length
    refresh.hidden = page.loading || page.error === 'blocked'
    stop.hidden = !page.loading
    quote.disabled = page.loading || !!page.error
    forward.disabled = !page.forward && !tabs.forward.length
    zoom.textContent = page.zoom + '%'
    pending.title = page.proposed ?? ''
    pending.textContent = page.proposed ? new URL(page.proposed).origin : ''
    prompt.hidden = !page.proposed
    status.hidden = !page.error
    status.textContent = (page.error ? t(`web.${page.error}`) : '') +
      (page.failedTarget ? ' ' + t('web.target') + ' ' + page.failedTarget : '')
    area.hidden = !!page.error
    return [bar, tools, prompt, status, area]
  } }
}

const cache = new WeakMap<HTMLElement, ReturnType<typeof controls>>()
export function webView(host: HTMLElement, handlers: Handlers, page: BrowserPage, tabs: State['tabs']) {
  let view = cache.get(host)
  if (view?.id !== page.id || view.locale !== localeRevision()) {
    view = controls(handlers, page.id)
    cache.set(host, view)
  }
  return view.update(page, tabs)
}

/** Re-measure only while a guest exists. Menus and approval UI always take priority. */
export function browserLayout(container: HTMLElement, layout: (rect: BrowserRect | null) => void) {
  let surface: HTMLElement | null = null
  let blocked = true
  const measure = () => queueLayout(container, () => {
    if (!surface?.isConnected || blocked || surface.hidden || document.hidden) return () => layout(null)
    const { x, y, width, height } = surface.getBoundingClientRect()
    const visible = width > 0 && height > 0 && !document.querySelector('dialog[open]') &&
      [0.02, 0.5, 0.98].every(a => [0.02, 0.5, 0.98].every(b => document.elementFromPoint(x + width*a, y + height*b) === surface))
    return () => layout(visible ? { x, y, width, height } : null)
  })
  const observer = new ResizeObserver(measure)
  return (hide: boolean) => {
    blocked = hide
    const node = container.querySelector<HTMLElement>('.web-surface')
    if (surface !== node) {
      observer.disconnect()
      if (surface) window.removeEventListener('resize', measure)
      surface = node
      if (surface) { observer.observe(surface); window.addEventListener('resize', measure) }
    }
    if (hide || !surface) layout(null)
    else measure()
  }
}
