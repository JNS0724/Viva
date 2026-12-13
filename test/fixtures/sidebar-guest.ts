// Standalone native-view experiment. HTTPS is fulfilled in memory, with no network fallback.
import { app, BrowserWindow, session, WebContentsView, webContents } from 'electron'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'

const origin = 'https://reader.invalid/'
const fixtures = new Map([
  [origin + 'blank', ''],
  [origin + 'report', '<h1>资料</h1><p>来源</p>'.repeat(19) +
    '<script>document.title="unexpected"</script><img src="https://other.invalid/image"><form action="/blank"></form>'],
  [origin + 'heavy', '<p>静态资料</p>'.repeat(12000)],
])
const allowed = (url: string, method: string) => method === 'GET' && fixtures.has(url)
const metrics = () => app.getAppMetrics().map(p => [p.type, p.pid, p.memory.workingSetSize])

async function probe() {
  const guest = session.fromPartition('reader-probe', { cache: false })
  assert.equal(guest.isPersistent(), false)
  guest.setPermissionCheckHandler(() => false)
  guest.setPermissionRequestHandler((_contents, _permission, done) => done(false))
  guest.setDisplayMediaRequestHandler((_request, done) => done({}))
  guest.on('will-download', event => event.preventDefault())
  guest.webRequest.onBeforeRequest((request, done) => done({
    cancel: request.resourceType !== 'mainFrame' || !allowed(request.url, request.method),
  }))
  let served = 0
  guest.protocol.handle('https', request => {
    if (!allowed(request.url, request.method)) return Response.error()
    served++
    return new Response('<!doctype html><title>Fixture</title>' + fixtures.get(request.url), {
      headers: { 'Content-Type': 'text/html;charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" },
    })
  })
  const win = new BrowserWindow({ width: 1000, height: 720, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const host = win.webContents
  await win.loadURL('data:text/html,' + encodeURIComponent(`<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <button id="open" style="position:fixed">Read</button><main style="height:3000px">Local report</main>
    <aside style="position:fixed;inset:40px 0 0 55%"></aside><dialog>Approve?</dialog>`))
  host.setZoomFactor(1.25)
  await host.executeJavaScript("scrollTo(0,800);document.querySelector('button').focus()")
  let current: WebContentsView | undefined
  let sequence = 0
  function close() {
    const view = current
    if (!view) return
    current = undefined
    sequence++
    win.contentView.removeChildView(view)
    const page = view.webContents
    page.off('before-input-event', escape)
    page.off('will-navigate', deny)
    page.off('will-frame-navigate', deny)
    page.off('will-redirect', deny)
    page.off('render-process-gone', close)
    if (!page.isDestroyed()) page.close()
  }
  function escape(event: Electron.Event, input: Electron.Input) {
    if (input.key === 'Escape' && input.type === 'keyDown' && !input.isComposing) {
      event.preventDefault()
      close()
      host.focus()
    }
  }
  function deny(event: Electron.Event) { event.preventDefault() }
  win.on('close', close)
  win.on('hide', close)
  host.on('did-start-navigation', close)
  host.on('render-process-gone', close)
  async function open(url: string) {
    assert(allowed(url, 'GET'))
    close()
    const seq = ++sequence
    const view = current = new WebContentsView({ webPreferences: {
      session: guest, contextIsolation: true, nodeIntegration: false, sandbox: true,
      javascript: false, plugins: false, webSecurity: true, navigateOnDragDrop: false,
    } })
    const page = view.webContents
    page.on('before-input-event', escape)
    page.on('will-navigate', deny)
    page.on('will-frame-navigate', deny)
    page.on('will-redirect', deny)
    page.on('render-process-gone', close)
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    await page.loadURL(url)
    if (seq !== sequence) return
    const rect: Electron.Rectangle = await host.executeJavaScript("document.querySelector('aside').getBoundingClientRect().toJSON()")
    if (seq !== sequence) return
    const zoom = host.getZoomFactor()
    const { width, height } = win.getContentBounds()
    const x = Math.max(0, Math.ceil(rect.x * zoom))
    const y = Math.max(0, Math.ceil(rect.y * zoom))
    view.setBounds({ x, y, width: Math.min(width, Math.floor((rect.x + rect.width) * zoom)) - x,
      height: Math.min(height, Math.floor((rect.y + rect.height) * zoom)) - y })
    win.contentView.addChildView(view)
    page.focus()
    return view
  }
  for (const url of ['file:///tmp/x', 'http://localhost/', 'https://127.0.0.1/', 'https://x@reader.invalid/report', origin + 'other'])
    await assert.rejects(open(url))
  assert(!allowed(origin + 'report', 'POST'))
  assert.equal(served, 0)
  console.log('baseline', metrics())
  for (const url of fixtures.keys()) {
    const times: number[] = []
    for (let i = 0; i < 30; i++) {
      const start = performance.now()
      const view = await open(url)
      assert(view)
      const page = view.webContents
      assert.equal(page.getTitle(), 'Fixture')
      times.push(Math.round(performance.now() - start))
      if (i === 0 || i === 29) console.log(url.slice(origin.length), i + 1, metrics())
      view.setVisible(false)
      assert(!view.getVisible())
      await host.executeJavaScript("document.querySelector('dialog').showModal(); document.querySelector('dialog').close()")
      view.setVisible(true)
      if (!i) {
        page.focus()
        page.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      } else close()
      for (let j = 0; j < 100 && !page.isDestroyed(); j++) await wait(10)
      assert(page.isDestroyed() && !current)
      assert.equal(win.contentView.children.includes(view), false)
      assert.equal(await host.executeJavaScript('scrollY'), 800)
      assert.equal(webContents.getAllWebContents().filter(c => c.session === guest).length, 0)
    }
    const first = times[0]
    times.sort((a,b) => a-b)
    console.log({ first, median: times[14], p95: times[28], peak: times[29] })
  }
  assert.equal(served, 90)
  await wait(30000)
  assert.deepEqual(guest.serviceWorkers.getAllRunning(), {})
  assert.equal((await guest.cookies.get({})).length, 0)
  console.log('after 30s', metrics(), 'cache bytes', await guest.getCacheSize())
  guest.protocol.unhandle('https')
  win.destroy()
}
app.whenReady().then(probe).then(() => app.exit(0), error => { console.error(error); app.exit(1) })
