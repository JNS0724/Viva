import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Browser, BrowserContext } from 'playwright-core'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { BrowserRequest } from '../shared/browser-tool.ts'
import { t } from '../shared/i18n/translate.ts'
import type { createBrowserAccounts } from './browser-accounts.ts'

type Args = Record<string, unknown>
const browserTimeoutMs = 15_000
const MAX_SNAPSHOT = 12_000

function webUrl(value: string) {
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error(t('main.browser.invalid.url'))
  return url
}

function accountName(value: string) {
  const name = value.trim()
  if (!name || name.length > 64 || /[\u0000-\u001F]/.test(name)) throw new Error(t('main.browser.invalid.account'))
  return name
}

async function connectMcp(context: BrowserContext, signal: AbortSignal) {
  const [{ Client, InMemoryTransport }, { createConnection }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@playwright/mcp'),
  ])
  signal.throwIfAborted()
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'viva-browser-'))
  const client = new Client({ name: 'viva-browser', version: '1' })
  const server = await createConnection({ outputDir, snapshot: { mode: 'none' } }, async () => context)
  const [frontend, backend] = InMemoryTransport.createLinkedPair()
  const close = async () => {
    await client.close().catch(() => undefined)
    await server.close().catch(() => undefined)
    await context.close().catch(() => undefined)
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => undefined)
  }
  try {
    await server.connect(backend)
    await client.connect(frontend)
    signal.throwIfAborted()
  } catch (error) {
    await close()
    throw error
  }

  async function call(name: string, args: Args, signal: AbortSignal) {
    const result = await client.callTool({ name, arguments: args }, { signal, timeout: browserTimeoutMs })
    const content = result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n')
    if (result.isError) {
      if (/\bRef .*not found|snapshot.*ref/i.test(content)) throw new Error(t('main.browser.stale.ref'))
      throw new Error(t('main.browser.action.failed'))
    }
    return content
  }
  return { call, close }
}

type View = Awaited<ReturnType<typeof connectMcp>> & {
  account: string | null
  origin: string | null
  context: BrowserContext
  refs: Set<string>
}
type Login = { browser: Browser; context: BrowserContext; origin: string; account: string }
type Slot = { tail: Promise<unknown>; closed: boolean; view?: View; login?: Login; pending: Map<string, AbortController> }

/** One desk per backend/DSH connection. The bridge admits only attached tasks. */
export function createBrowserDesk(accounts: ReturnType<typeof createBrowserAccounts>) {
  const tasks = new Map<string, Slot>()
  let background: Promise<Browser> | undefined
  let disposing: Promise<void> | undefined

  async function launch(headless: boolean) {
    const { chromium } = await import('playwright-core')
    try { return await chromium.launch({ channel: 'chrome', headless, env: scrubbedParentEnv(), timeout: browserTimeoutMs }) }
    catch { throw new Error(t('main.browser.chrome.failed')) }
  }

  function backgroundBrowser() {
    if (background) return background
    const pending = launch(true)
    background = pending
    const clear = () => { if (background === pending) background = undefined }
    void pending.then(browser => browser.once('disconnected', clear), clear)
    return pending
  }

  async function snapshot(view: View, signal: AbortSignal) {
    const text = await view.call('browser_snapshot', {}, signal)
    const pageUrl = text.match(/^- Page URL: (.+)$/m)?.[1]
    if (view.origin && (!pageUrl || new URL(pageUrl).origin !== view.origin)) throw new Error(t('main.browser.origin.changed'))
    const yaml = text.match(/```ya?ml\r?\n([\s\S]*?)\r?\n```/i)?.[1]
    if (yaml === undefined) throw new Error(t('main.browser.snapshot.failed'))
    const shown = yaml.slice(0, MAX_SNAPSHOT)
    view.refs = new Set([...shown.matchAll(/\[ref=((?:f\d+)?e\d+)\]/g)].map(match => match[1]))
    return [pageUrl, shown, ...(shown.length < yaml.length ? [t('main.browser.snapshot.truncated')] : [])].filter(Boolean).join('\n')
  }

  async function open(slot: Slot, url: URL, account: string | null, signal: AbortSignal) {
    const origin = account ? url.origin : null
    if (!slot.view || slot.view.origin !== origin || slot.view.account !== account || !slot.view.context.browser()?.isConnected()) {
      const storageState = account ? accounts.load(url.origin, account) : undefined
      const previous = slot.view
      slot.view = undefined
      await previous?.close()
      const browser = await backgroundBrowser()
      signal.throwIfAborted()
      const context = await browser.newContext({ storageState, acceptDownloads: false })
      try {
        if (origin) await context.route('**/*', route => {
          const request = route.request()
          // Keep the approved account on its own site. Subresources and embedded frames may use a CDN or IdP.
          if (!request.isNavigationRequest() || new URL(request.url()).origin === origin) return route.continue()
          // A popup can navigate before Playwright has published its frame.
          try { if (request.frame().parentFrame()) return route.continue() }
          catch { /* Treat an unassigned navigation as top-level. */ }
          return route.abort()
        })
        slot.view = { ...await connectMcp(context, signal), context, account, origin, refs: new Set() }
      } catch (error) {
        await context.close().catch(() => undefined)
        throw error
      }
    }
    const view = slot.view
    view.refs.clear()
    await view.call('browser_navigate', { url: url.href }, signal)
    return snapshot(view, signal)
  }

  async function run(slot: Slot, { tool, args }: BrowserRequest, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    switch (tool) {
      case 'browser_accounts': {
        const entries = accounts.list()
        return entries.length ? entries.map(({ origin, name }) => `${name} — ${origin}`).join('\n') : t('main.browser.accounts.empty')
      }
      case 'browser_login': {
        const url = webUrl(args.url)
        const account = accountName(args.account)
        await slot.login?.browser.close().catch(() => undefined)
        slot.login = undefined
        const browser = await launch(false)
        const cancel = () => { void browser.close().catch(() => undefined) }
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          const context = await browser.newContext({ acceptDownloads: false })
          const page = await context.newPage()
          await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: browserTimeoutMs })
          signal.throwIfAborted()
          slot.login = { browser, context, origin: url.origin, account }
          return t('main.browser.login.opened')
        } catch (error) {
          await browser.close().catch(() => undefined)
          throw error
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      }
      case 'browser_save_login': {
        const login = slot.login
        if (!login?.browser.isConnected()) throw new Error(t('main.browser.login.missing'))
        if (!login.context.pages().some(page => URL.canParse(page.url()) && new URL(page.url()).origin === login.origin)) {
          throw new Error(t('main.browser.login.origin', { origin: login.origin }))
        }
        const state = await login.context.storageState({ indexedDB: true })
        signal.throwIfAborted()
        accounts.save(login.origin, login.account, state)
        slot.login = undefined
        await login.browser.close().catch(() => undefined)
        return t('main.browser.login.saved', { origin: login.origin, account: login.account })
      }
      case 'browser_open': return open(slot, webUrl(args.url), args.account ? accountName(args.account) : null, signal)
    }

    const view = slot.view
    if (!view) throw new Error(t('main.browser.open.first'))
    if (tool === 'browser_snapshot') return snapshot(view, signal)
    const target = args.ref.trim().replace(/^(?:ref=|@)/, '')
    if (!view.refs.has(target)) throw new Error(t('main.browser.stale.ref'))
    view.refs.clear()
    if (tool === 'browser_click') await view.call('browser_click', { target }, signal)
    else if (tool === 'browser_fill') await view.call('browser_type', { target, text: args.text }, signal)
    else await view.call('browser_select_option', { target, values: [args.value] }, signal)
    return snapshot(view, signal)
  }

  async function close(sessionId: string) {
    const slot = tasks.get(sessionId)
    if (!slot) return
    slot.closed = true
    for (const controller of slot.pending.values()) controller.abort()
    await slot.tail.catch(() => undefined)
    await Promise.allSettled([slot.view?.close(), slot.login?.browser.close()])
    if (tasks.get(sessionId) === slot) tasks.delete(sessionId)
  }

  return {
    execute(request: BrowserRequest) {
      if (disposing) return Promise.reject(new Error(t('main.browser.task.only')))
      const { sessionId, callId } = request
      let slot = tasks.get(sessionId)
      if (!slot) {
        slot = { tail: Promise.resolve(), closed: false, pending: new Map() }
        tasks.set(sessionId, slot)
      }
      if (slot.closed || slot.pending.has(callId)) return Promise.reject(new Error(t('main.browser.invalid')))
      const owner = slot
      const controller = new AbortController()
      owner.pending.set(callId, controller)
      const action = owner.tail.then(() => run(owner, request, controller.signal))
      owner.tail = action.catch(() => undefined)
      return action.finally(() => owner.pending.delete(callId))
    },
    cancel(sessionId: string, callId: string) { tasks.get(sessionId)?.pending.get(callId)?.abort() },
    close,
    dispose() {
      disposing ??= (async () => {
        await Promise.allSettled([...tasks.keys()].map(close))
        const browser = await background?.catch(() => undefined)
        background = undefined
        await browser?.close().catch(() => undefined)
      })()
      return disposing
    },
  }
}
