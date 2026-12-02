import type { ElectronApplication, Page } from '@playwright/test'
import type { SmokeAppWindow, SmokeContents } from './smoke-kit.ts'

/** Transport only. Scenario code and assertions stay in the test process. */
export async function electronWindow(application: ElectronApplication, page: Page): Promise<SmokeAppWindow> {
  const window = await application.browserWindow(page)
  const contents: SmokeContents = {
    executeJavaScript: code => page.evaluate(code),
    async capturePage(rect) {
      const data = await window.evaluate(async (window, rect) => (await window.webContents.capturePage(rect)).toPNG().toString('base64'), rect)
      const buffer = Buffer.from(data, 'base64')
      return { toPNG: () => buffer }
    },
    // Native input requires an OS-focused window. Use the page pointer for hover assertions in background runs.
    sendInputEvent: event => event.type === 'mouseMove'
      ? page.mouse.move(event.x, event.y)
      : window.evaluate((window, event) => window.webContents.sendInputEvent(event), event),
    getZoomFactor: () => window.evaluate(window => window.webContents.getZoomFactor()),
    setZoomFactor: factor => window.evaluate((window, factor) => { window.webContents.setZoomFactor(factor) }, factor),
    on(_event, listener) {
      page.on('console', message => listener({ level: message.type(), message: message.text() }))
      page.on('pageerror', error => listener({ level: 'error', message: error.message }))
      page.on('crash', () => listener({ level: 'error', message: 'Renderer crashed' }))
    },
  }
  return {
    webContents: contents,
    getSize: () => window.evaluate(window => window.getSize()),
    setSize: (width, height) => window.evaluate((window, size) => { window.setSize(size.width, size.height) }, { width, height }),
    center: () => window.evaluate(window => { window.center() }),
  }
}

/** A desktop island's WebContents lives in the same application but has its own renderer. */
export async function islandContents(application: ElectronApplication): Promise<SmokeContents> {
  const findPage = () => application.windows().find(window => !window.isClosed() && window.url().endsWith('/desk.html'))
  let page = findPage()
  for (let attempt = 0; !page && attempt < 150; attempt++) {
    await new Promise<void>(resolve => setTimeout(resolve, 100))
    page = findPage()
  }
  if (!page) throw new Error('Desktop island has no renderer')
  const desktop = page
  return {
    executeJavaScript: code => desktop.evaluate(code),
    async capturePage(rect) {
      const buffer = await desktop.screenshot(rect ? { clip: rect, omitBackground: true } : { omitBackground: true })
      return { toPNG: () => buffer }
    },
    async sendInputEvent(event) {
      if (event.type === 'mouseMove') {
        await desktop.mouse.move(event.x, event.y)
        return
      }
      const handle = await application.browserWindow(desktop)
      try {
        await handle.evaluate((window, event) => window.webContents.sendInputEvent(event), event)
      } finally {
        await handle.dispose()
      }
    },
    async getZoomFactor() {
      const handle = await application.browserWindow(desktop)
      try {
        return await handle.evaluate(window => window.webContents.getZoomFactor())
      } finally {
        await handle.dispose()
      }
    },
    async setZoomFactor(factor) {
      const handle = await application.browserWindow(desktop)
      try {
        await handle.evaluate((window, factor) => { window.webContents.setZoomFactor(factor) }, factor)
      } finally {
        await handle.dispose()
      }
    },
    on(_event, listener) {
      desktop.on('console', message => listener({ level: message.type(), message: message.text() }))
      desktop.on('pageerror', error => listener({ level: 'error', message: error.message }))
      desktop.on('crash', () => listener({ level: 'error', message: 'Renderer crashed' }))
    },
  }
}
