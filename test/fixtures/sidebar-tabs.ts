// node test/fixtures/run-sidebar-guest.ts --tabs (temporary profile, local responses only).
import { app, BrowserWindow, Menu, session, WebContentsView, webContents } from 'electron'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'

const origin = 'https://reader.invalid/'
function sample() {
  const processes = app.getAppMetrics()
  return { processes: processes.length,
    workingSetMiB: Math.round(processes.reduce((sum, p) => sum + p.memory.workingSetSize, 0) / 1024),
    cpu: +processes.reduce((sum, p) => sum + p.cpu.percentCPUUsage, 0).toFixed(2) }
}
function latency(ms: number[]) {
  const sorted = [...ms].sort((a,b) => a-b)
  return [sorted[14], sorted[28]].map(n => Math.round(n))
}
async function probe() {
  const isolated = session.fromPartition('persist:viva-reader', { cache: false })
  isolated.protocol.handle('https', request => request.url.startsWith(origin)
    ? new Response('<!doctype html><input><p style="height:5000px">report</p>', { headers: { 'Content-Type': 'text/html' } })
    : Response.error())
  const win = new BrowserWindow({ width: 900, height: 640 })
  await win.loadURL('data:text/html,<button>Host</button><dialog>Approve</dialog>')
  const host = win.webContents
  const views = new Set<WebContentsView>()
  function show(target?: WebContentsView) {
    for (const v of views) {
      v.setVisible(false)
      if (v !== target && win.contentView.children.includes(v)) win.contentView.removeChildView(v)
      v.webContents.setAudioMuted(true)
    }
    host.focus()
    if (target) {
      if (!win.contentView.children.includes(target)) win.contentView.addChildView(target)
      target.setBounds({ x: 420, y: 40, width: 460, height: 520 })
      target.setVisible(true)
      target.webContents.setAudioMuted(false)
      target.webContents.focus()
    }
    for (const v of views) {
      assert.equal(v.getVisible(), v === target)
      assert.equal(v.webContents.isAudioMuted(), v !== target)
    }
  }
  win.on('hide', () => show())
  win.on('minimize', () => show())
  async function create(n: number) {
    const v = new WebContentsView({ webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false } })
    v.setVisible(false)
    views.add(v)
    await v.webContents.loadURL(origin + n)
    show(v)
    await v.webContents.executeJavaScript("document.querySelector('input').value='draft';scrollTo(0,600)")
    return v
  }
  async function destroy(v: WebContentsView) {
    views.delete(v)
    if (win.contentView.children.includes(v)) win.contentView.removeChildView(v)
    const done = once(v.webContents, 'destroyed')
    v.webContents.close()
    await done
  }
  const guestCount = () => webContents.getAllWebContents().filter(c => c.session === isolated).length
  async function verify(v: WebContentsView) {
    assert.deepEqual(await v.webContents.executeJavaScript("[document.querySelector('input').value,scrollY]"), ['draft',600])
  }
  console.log('baseline', sample())
  for (let round = 1; round <= 3; round++) for (const count of [1,2]) {
    const open: number[] = [], warm: number[] = []
    const first = await create(0)
    if (count === 2) await create(1)
    const pages = Array.from(views)
    for (let j = 0; j < 30; j++) {
      const start = performance.now()
      const v = pages[j % count]
      show(v)
      await v.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))')
      warm.push(performance.now()-start)
      await verify(v)
    }
    await wait(1000)
    const live = sample()
    show()
    await wait(1000)
    const collapsed = sample()
    if (count === 2) {
      await host.executeJavaScript("document.querySelector('dialog').showModal()")
      await first.webContents.loadURL(origin + 'hidden')
      assert(!first.getVisible())
      console.log('focus',host.isFocused(),first.webContents.isFocused(),webContents.getFocusedWebContents()?.id,host.id,await host.executeJavaScript('document.hasFocus()'))
      assert(await host.executeJavaScript('document.hasFocus()'))
      await host.executeJavaScript("document.querySelector('dialog').close()")
      const second = pages[1]
      show(second)
      const navigated = once(second.webContents, 'did-navigate-in-page')
      await second.webContents.executeJavaScript("history.pushState({}, '', '#next')", true)
      await navigated
      await wait(50)
      assert(second.webContents.navigationHistory.canGoBack())
      const back = once(second.webContents, 'did-navigate-in-page')
      second.webContents.navigationHistory.goBack()
      await back
      await wait(50)
      assert(second.webContents.navigationHistory.canGoForward())
      const forward = once(second.webContents, 'did-navigate-in-page')
      second.webContents.navigationHistory.goForward()
      await forward
      console.log('history ok')
      show()
      const menu = Menu.buildFromTemplate([{ label: 'Test' }])
      setTimeout(() => menu.closePopup(win), 100)
      menu.popup({ window: win })
      await wait(100)
      console.log('menu ok')
      show(second)
      const hidden = once(win, "hide")
      win.hide()
      await hidden
      assert(!second.getVisible())
      const shown = once(win, "show")
      win.show()
      await shown
      show(second)
      await verify(second)
      console.log('hide ok')
      const gone = once(first.webContents, 'render-process-gone')
      first.webContents.forcefullyCrashRenderer()
      await gone
      console.log('crash ok')
      await verify(second)
    }
    for (const v of views) await destroy(v)
    assert.equal(guestCount(),0)
    for (let j = 0; j < 30; j++) {
      const start = performance.now()
      for (let n = 0; n < count; n++) await create(n)
      open.push(performance.now()-start)
      for (const v of views) await destroy(v)
      assert.equal(guestCount(),0)
    }
    await isolated.clearData()
    await wait(1000)
    console.log(JSON.stringify({round,count,open:latency(open),warm:latency(warm),live,collapsed,closed:sample()}))
  }
  await wait(30000)
  console.log('closed30s',sample(),guestCount())
  isolated.protocol.unhandle('https')
  win.destroy()
}
app.whenReady().then(probe).then(() => app.exit(0), error => { console.error(error); app.exit(1) })
