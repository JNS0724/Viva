import { citationAddress, type WebQuote } from '../shared/file-quote.ts'
import { quoteExcerptInfo } from '../shared/message-quote.ts'
import { WebContentsView, session, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { MAX_LIVE_PAGES, browserAddress, browserBounds, type BrowserEvent, type BrowserPage, type BrowserRect } from '../shared/browser.ts'
import type { IpcRegistry } from '../shared/ipc-contract.ts'

/** One persistent site-data partition, never the main application's session. */
function createSession() {
  const isolated = session.fromPartition('persist:viva-reader', { cache: false })
  isolated.setPermissionCheckHandler(() => false)
  isolated.setPermissionRequestHandler((_page, _name, done) => done(false))
  isolated.setDevicePermissionHandler(() => false)
  isolated.setDisplayMediaRequestHandler((_request, done) => done({}))
  isolated.on('will-download', event => event.preventDefault())
  isolated.webRequest.onBeforeRequest((request, done) => {
    const localResource = request.resourceType !== 'mainFrame' && /^(data|blob):/.test(request.url)
    done({ cancel: !localResource && !browserAddress(request.url) })
  })
  return isolated
}

export function registerBrowser(ipcMain: IpcRegistry, main: () => BrowserWindow | null, trusted: string) {
  let partition: Electron.Session | undefined
  let clearing = false
  const guests = new Map<number, ReturnType<typeof mount>>()
  function mount(win: BrowserWindow, id: number, initial: string, isolated: Electron.Session) {
    const host = win.webContents
    const view = new WebContentsView({ webPreferences: {
      session: isolated, nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true,
      sandbox: true, webSecurity: true, webviewTag: false, plugins: false, navigateOnDragDrop: false,
      disableDialogs: true, disableHtmlFullscreenWindowResize: true, devTools: false,
    } })
    const page = view.webContents
    const history = page.navigationHistory
    let attached = false
    let titleChanged = false
    let activation = 0
    let error: BrowserPage['error']
    let href = initial
    let requested = initial
    let documentSequence = 0
    let proposed: string | undefined
    let closed = false
    const send = (event: BrowserEvent) => {
      if (!closed && !host.isDestroyed()) host.send('browser:event', event)
    }
    function layout(next: BrowserRect | null) {
      if (closed) return
      const bounds = next && !error && win.isVisible() && !win.isMinimized() &&
        browserBounds(next, host.getZoomFactor(), win.getContentBounds())
      if (!bounds) {
        if (attached) {
          activation++
          view.setVisible(false)
          page.setAudioMuted(true)
          win.contentView.removeChildView(view)
          attached = false
        }
        return
      }
      if (!attached) {
        for (const guest of guests.values()) if (guest.id !== id) guest.layout(null)
        win.contentView.addChildView(view)
        attached = true
        activation++
        if (titleChanged) publish()
      }
      view.setBounds(bounds)
      view.setVisible(true)
      page.setAudioMuted(false)
    }
    function publish() {
      if (closed || page.isDestroyed()) return
      titleChanged = false
      send({ id, href, failedTarget: error ? requested : undefined, proposed, title: error ? '' : page.getTitle().slice(0, 256), error, loading: !error && page.isLoadingMainFrame(),
        back: history.canGoBack(), forward: history.canGoForward(), zoom: Math.round(page.getZoomFactor() * 100) })
    }
    function fail(reason: BrowserPage['error']) {
      if (closed) return
      error = reason
      layout(null)
      publish()
    }
    function load(url: string) {
      requested = url
      proposed = undefined
      error = undefined
      void page.loadURL(url).catch(() => { /* did-fail-load reports navigation failures. */ })
    }
    function close() {
      if (closed) return
      closed = true
      guests.delete(id)
      win.off('show', measure)
      win.off('restore', measure)
      win.off('hide', leave)
      win.off('minimize', leave)
      win.off('closed', close)
      host.off('did-start-navigation', navigateHost)
      host.off('render-process-gone', close)
      if (attached && !win.isDestroyed()) win.contentView.removeChildView(view)
      if (!page.isDestroyed()) page.close()
    }
    function leave() { layout(null) }
    function measure() { send({ id, key: 'measure' }) }
    win.on('show', measure)
    win.on('restore', measure)
    function navigateHost(event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) {
      if (event.isMainFrame && !event.isSameDocument) close()
    }
    win.on('hide', leave)
    win.on('minimize', leave)
    win.on('closed', close)
    host.on('did-start-navigation', navigateHost)
    host.on('render-process-gone', close)
    page.setWindowOpenHandler(({ url, postBody }) => {
      const target = browserAddress(url)
      if (!postBody && target && !closed && view.getVisible() && !proposed) {
        proposed = target
        publish()
      }
      return { action: 'deny' }
    })
    page.on('will-frame-navigate', event => {
      if (event.isMainFrame && !browserAddress(event.url)) event.preventDefault()
    })
    page.on('will-redirect', event => {
      if (event.isMainFrame && !browserAddress(event.url)) { event.preventDefault(); fail('blocked') }
    })
    page.on('did-start-navigation', event => {
      if (!event.isMainFrame || closed) return
      documentSequence++
      const next = browserAddress(event.url)
      if (!next) return fail('blocked')
      requested = next
      proposed = undefined
      publish()
    })
    page.on('did-navigate', (_event, url) => {
      if (closed) return
      const next = browserAddress(url)
      if (!next) return fail('blocked')
      href = requested = next
      error = undefined
      publish()
    })
    page.on('did-navigate-in-page', (_event, url, mainFrame) => {
      if (mainFrame && browserAddress(url)) { href = requested = url; publish() }
    })
    page.on('did-fail-load', (_event, code, _msg, url, top) => {
      if (!top || code === -3 || closed) return
      if (page.isLoadingMainFrame() && browserAddress(url) !== requested) return
      requested = browserAddress(url) ?? requested
      fail(code <= -200 && code >= -299 ? 'certificate' : 'failed')
    })
    page.on('did-stop-loading', () => {
      if (closed) return
      if (!error && !browserAddress(page.getURL())) return fail('failed')
      publish()
    })
    // Hidden pages can change their titles on a timer. Navigation and errors still publish immediately.
    page.on('page-title-updated', () => {
      if (attached) publish()
      else titleChanged = true
    })
    page.on('render-process-gone', () => fail('crash'))
    page.on('before-input-event', (event, input) => {
      if (!attached) { event.preventDefault(); return }
      if (input.type !== 'keyDown' || input.isComposing) return
      if (input.key === 'Escape') { event.preventDefault(); host.focus(); send({ id, key: 'escape' }) }
      if ((input.meta || input.control) && input.key.toLowerCase() === 'f') {
        event.preventDefault()
        host.focus()
        send({ id, key: 'find' })
      }
    })
    view.setVisible(false)
    page.setAudioMuted(true)
    load(initial)
    async function excerpt(expected: string): Promise<WebQuote | null> {
      const generation = documentSequence, visible = activation
      const valid = () => attached && visible === activation && !closed && !error && !page.isDestroyed() && !page.isLoadingMainFrame() &&
        generation === documentSequence && page.getURL() === expected && href === expected
      const address = citationAddress(expected)
      if (!address || !valid()) return null
      // Only a fixed main-frame selection read, never page HTML, form fields or caller-supplied code.
      const selected: unknown = await page.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
        if (document.activeElement?.matches('input,textarea,iframe') || document.activeElement?.isContentEditable) return ''
        const text = window.getSelection()?.toString().trim() ?? ''
        return text.length > 2000 ? text.slice(0, 1000) + text.slice(-1000) : text
      })()` }]).catch(() => null)
      if (!valid() || typeof selected !== 'string') return null
      const name = page.getTitle().replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 255)
      return { kind: 'web', name: name || new URL(address).host, href: address, ...quoteExcerptInfo(selected) }
    }
    return { win, id, close, layout, page, publish, fail, excerpt, load, retry: () => load(error ? requested : href),
      popup(accept?: string) {
        const url = proposed
        proposed = undefined
        if (url && accept === url) load(url)
        publish()
      } }
  }
  function owner(event: IpcMainInvokeEvent) {
    const win = main(), frame = event.senderFrame
    if (!win || win.isDestroyed() || win.webContents !== event.sender || !frame ||
      frame !== event.sender.mainFrame || frame.url !== trusted) return null
    return { win, frame }
  }
  ipcMain.handle('browser:clear', async (event: IpcMainInvokeEvent) => {
    if (!owner(event) || clearing) return false
    clearing = true
    try {
      for (const guest of guests.values()) guest.close()
      const isolated = partition ??= createSession()
      await isolated.closeAllConnections()
      await isolated.clearAuthCache()
      await isolated.clearData()
      await isolated.cookies.flushStore()
      return true
    } catch { return false } finally { clearing = false }
  })
  ipcMain.handle('browser:excerpt', (event: IpcMainInvokeEvent, id, href) => {
    const guest = guests.get(id)
    return guest && guest.win === owner(event)?.win ? guest.excerpt(href) : null
  })
  ipcMain.handle('browser:command', (event: IpcMainInvokeEvent, id, cmd) => {
    const source = owner(event)
    if (!source || clearing) return false
    const { win } = source
    const active = guests.get(id)
    if (cmd.action === 'close') {
      if (active?.win === win) active.close()
      return true
    }
    if (cmd.action === 'open') {
      const href = browserAddress(cmd.href)
      if (!href || active || guests.size >= MAX_LIVE_PAGES || !win.isVisible() || win.isMinimized()) return false
      guests.set(id, mount(win, id, href, partition ??= createSession()))
      return true
    }
    if (!active || active.win !== win) return false
    if (cmd.action === 'navigate') {
      const href = browserAddress(cmd.href)
      if (!href) return false
      active.load(href)
      return true
    }
    const { page, publish } = active
    const history = page.navigationHistory
    switch (cmd.action) {
      case 'layout': active.layout(cmd.rect); break
      case 'accept': case 'dismiss': active.popup(cmd.action === 'accept' ? cmd.href : undefined); break
      case 'back': if (history.canGoBack()) history.goBack(); break
      case 'forward': if (history.canGoForward()) history.goForward(); break
      case 'stop': page.stop(); active.fail('stopped'); break
      case 'reload': active.retry(); break
      case 'find':
        if (cmd.text) page.findInPage(cmd.text, { findNext: !cmd.next })
        else page.stopFindInPage('clearSelection')
        break
      default:
        page.setZoomFactor(cmd.action === 'reset' ? 1 : Math.max(0.5, Math.min(2, page.getZoomFactor() + (cmd.action === 'in' ? 0.1 : -0.1))))
        publish()
    }
    return true
  })
}
