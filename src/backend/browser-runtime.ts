import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import {
  parseBrowserAccountName,
  parseBrowserWebUrl,
  sameAccountSite,
  type BrowserRequest,
} from '../shared/browser-tool.ts'
import { t } from '../shared/i18n/translate.ts'
import type { createBrowserAccounts } from './browser-accounts.ts'

type Args = Record<string, unknown>
const launchTimeoutMs = 15_000
const mcpCallTimeoutMs = 35_000
const MAX_OUTPUT_CHARS = 16_000
const MAX_CACHED_OUTPUT = 250_000
const MAX_ERROR_CHARS = 2_000
const MAX_OPEN_VIEWS_FALLBACK = 6
const MAX_TABS_PER_VIEW = 6
const MAX_LOGIN_ORIGIN_RETRIES = 5
const LOGIN_REDIRECT_SETTLE_MS = 250
const DEFAULT_FIND_MAX_RESULTS = 20
const MAX_FIND_MAX_RESULTS = 100

function webUrl(value: string) {
  const url = parseBrowserWebUrl(value)
  if (!url) throw new Error(t('main.browser.invalid.url'))
  return url
}

function accountName(value: string) {
  const name = parseBrowserAccountName(value)
  if (!name) throw new Error(t('main.browser.invalid.account'))
  return name
}

function normalizeTarget(value: string): string {
  return value.trim().replace(/^(?:ref=|@)(?=(?:f\d+)?e\d+$)/, '')
}

function stripHostSections(raw: string): string {
  return raw.replace(/(?:^|\r?\n)### (?:Events|Paused)\r?\n[\s\S]*$/, '').trimEnd()
}

function formatMcpError(raw: string): string {
  const cleaned = stripHostSections(raw).replace(/^### Error\r?\n/, '').trim()
  return cleaned ? cleaned.slice(0, MAX_ERROR_CHARS) : t('main.browser.action.failed')
}

function hasModalState(text: string): boolean {
  return /^### Modal state$/m.test(text)
}

export interface McpConnection {
  call: (name: string, args: Args, signal: AbortSignal) => Promise<string>
  close: () => Promise<void>
  isUnsettled?: () => boolean
}

async function defaultConnectMcp(context: BrowserContext, signal: AbortSignal): Promise<McpConnection> {
  const [{ Client, InMemoryTransport }, { createConnection }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@playwright/mcp'),
  ])
  signal.throwIfAborted()
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'viva-browser-'))
  const client = new Client({ name: 'viva-browser', version: '1' })
  const server = await createConnection({
    outputDir,
    outputMaxSize: 8 * 1024 * 1024,
    snapshot: { mode: 'none' },
    codegen: 'none',
    webmcp: false,
    imageResponses: 'omit',
    redactUrlParams: ['access_token', 'id_token', 'refresh_token', 'token', 'code'],
  }, async () => context)
  const [frontend, backend] = InMemoryTransport.createLinkedPair()
  let unsettled = false
  const close = async () => {
    await context.close().catch(() => undefined)
    await client.close().catch(() => undefined)
    await server.close().catch(() => undefined)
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
    let result: Awaited<ReturnType<typeof client.callTool>>
    try {
      result = await client.callTool({ name, arguments: args }, { signal, timeout: mcpCallTimeoutMs })
    } catch (error) {
      unsettled = true
      throw error
    }
    const raw = result.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n')
    const content = stripHostSections(raw)
    if (result.isError) throw new Error(formatMcpError(content))
    return content
  }
  return { call, close, isUnsettled: () => unsettled }
}

type View = McpConnection & {
  account: string | null
  accountSealed: string | null
  origin: string | null
  context: BrowserContext
  blockedNavigation: boolean
  lastSnapshot?: string
}
export type ConfirmLogin = (origin: string, account: string, signal: AbortSignal, instructions?: string) => Promise<boolean>
type Slot = {
  tail: Promise<unknown>
  closed: boolean
  view?: View
  pending: Map<string, AbortController>
  lastUsed: number
}

export interface BrowserDeskOptions {
  launchBrowser?: (headless: boolean) => Promise<Browser>
  connectMcp?: (context: BrowserContext, signal: AbortSignal) => Promise<McpConnection>
  maxOpenViews?: number
}

/** One desk per backend/DSH connection. The bridge admits only attached tasks. */
export function createBrowserDesk(
  accounts: ReturnType<typeof createBrowserAccounts>,
  options: BrowserDeskOptions = {},
) {
  const tasks = new Map<string, Slot>()
  const guardedPages = new WeakMap<Page, Promise<boolean>>()
  const maxOpenViews = Math.max(1, options.maxOpenViews ?? MAX_OPEN_VIEWS_FALLBACK)
  const connectMcp = options.connectMcp ?? defaultConnectMcp
  let background: Promise<Browser> | undefined
  let disposing: Promise<void> | undefined
  let tick = 0

  async function defaultLaunch(headless: boolean) {
    const { chromium } = await import('playwright-core')
    try {
      return await chromium.launch({
        channel: 'chrome',
        chromiumSandbox: true,
        headless,
        env: scrubbedParentEnv(),
        timeout: launchTimeoutMs,
      })
    } catch {
      throw new Error(t('main.browser.chrome.failed'))
    }
  }
  const launch = options.launchBrowser ?? defaultLaunch

  function backgroundBrowser() {
    if (background) return background
    const pending = launch(true)
    background = pending
    const clear = () => { if (background === pending) background = undefined }
    void pending.then(browser => browser.once('disconnected', clear), clear)
    return pending
  }

  function closeIdleBackgroundIfUnused() {
    if (!background) return
    for (const slot of tasks.values()) {
      if (slot.view || slot.pending.size > 0) return
    }
    const closing = background
    background = undefined
    void closing.then(browser => browser.close()).catch(() => undefined)
  }

  async function evictIdleViewsIfNeeded(keepSlot: Slot) {
    const openCount = [...tasks.values()].filter(slot => slot.view).length
    let excess = openCount - maxOpenViews
    if (excess <= 0) return
    const candidates = [...tasks.entries()]
      .filter(([, slot]) => slot !== keepSlot && !slot.closed && slot.view && slot.pending.size === 0)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [id, candidate] of candidates) {
      if (excess <= 0) break
      if (candidate.pending.size > 0 || !candidate.view) continue
      const evicted = candidate.view
      candidate.view = undefined
      if (!candidate.closed && candidate.pending.size === 0) tasks.delete(id)
      excess -= 1
      await evicted.close()
    }
  }

  function findAuthorizedPage(context: BrowserContext, targetOrigin: string): Page | undefined {
    const active = context.pages().filter(openPage => {
      if (openPage.isClosed()) return false
      const current = openPage.url()
      return Boolean(current && current !== 'about:blank')
    })
    const latest = active.at(-1)
    return latest && sameAccountSite(latest.url(), targetOrigin) ? latest : undefined
  }

  function waitForAuthorizedPage(context: BrowserContext, targetOrigin: string, signal: AbortSignal): Promise<Page | undefined> {
    const immediate = findAuthorizedPage(context, targetOrigin)
    if (immediate || signal.aborted) return Promise.resolve(immediate)
    return new Promise(resolve => {
      const tracked = context.pages().filter(openPage => !openPage.isClosed())
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        for (const openPage of tracked) openPage.off('framenavigated', check)
        resolve(findAuthorizedPage(context, targetOrigin))
      }
      const check = () => {
        if (findAuthorizedPage(context, targetOrigin)) finish()
      }
      const timer = setTimeout(finish, LOGIN_REDIRECT_SETTLE_MS)
      signal.addEventListener('abort', finish, { once: true })
      for (const openPage of tracked) openPage.on('framenavigated', check)
    })
  }

  function ensurePageRedirectGuard(context: BrowserContext, page: Page, origin: string, onBlocked: () => void): Promise<boolean> {
    if (typeof context.newCDPSession !== 'function') return Promise.resolve(true)
    let pending = guardedPages.get(page)
    if (!pending) {
      pending = (async () => {
        const cdp = await context.newCDPSession(page)
        const { targetInfo } = await cdp.send('Target.getTargetInfo') as { targetInfo: { targetId: string } }
        const mainFrameId = targetInfo.targetId
        cdp.on('Fetch.requestPaused', (event: {
          requestId: string
          frameId?: string
          resourceType?: string
          responseStatusCode?: number
          responseHeaders?: Array<{ name: string; value: string }>
          request: { url: string }
        }) => {
          const status = event.responseStatusCode ?? 0
          const location = event.responseHeaders?.find(h => h.name.toLowerCase() === 'location')?.value
          if (status >= 300 && status < 400 && location !== undefined && (!event.frameId || event.frameId === mainFrameId)) {
            const nextUrl = URL.canParse(location, event.request.url) ? new URL(location, event.request.url) : null
            if (!nextUrl || !sameAccountSite(nextUrl, origin)) {
              onBlocked()
              void cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined)
              return
            }
          }
          void cdp.send('Fetch.continueResponse', { requestId: event.requestId }).catch(() => undefined)
        })
        await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Response' }] })
        return true
      })().catch(() => false)
      guardedPages.set(page, pending)
    }
    return pending
  }

  function enforceViewOrigin(view: View) {
    if (!view.origin) return
    const blocked = view.blockedNavigation
    view.blockedNavigation = false
    const pages = view.context.pages().filter(page => !page.isClosed())
    let violated = blocked
    for (const page of pages) {
      const current = page.url()
      if (!current || current === 'about:blank' || current.startsWith('chrome-error:')) continue
      if (!sameAccountSite(current, view.origin)) {
        violated = true
        void page.close().catch(() => undefined)
      }
    }
    if (violated) throw new Error(t('main.browser.origin.changed'))
  }

  function truncateOutput(fullText: string): string {
    if (fullText.length <= MAX_OUTPUT_CHARS) return fullText
    const shown = fullText.slice(0, MAX_OUTPUT_CHARS)
    return `${shown}\n${t('main.browser.output.truncated', { shown: String(MAX_OUTPUT_CHARS), total: String(fullText.length) })}`
  }

  function sliceSnapshot(fullText: string, offset = 0): string {
    const bounded = fullText.slice(0, MAX_CACHED_OUTPUT)
    const start = Math.min(offset, bounded.length)
    const end = Math.min(bounded.length, start + MAX_OUTPUT_CHARS)
    const shown = bounded.slice(start, end)
    if (end < bounded.length) {
      return `${shown}\n${t('main.browser.snapshot.truncated', { shown: String(end), total: String(fullText.length), nextOffset: String(end) })}`
    }
    if (fullText.length > bounded.length) {
      return `${shown}\n${t('main.browser.output.truncated', { shown: String(end), total: String(fullText.length) })}`
    }
    return shown
  }

  async function callView(slot: Slot, view: View, name: string, args: Args, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    let onAbort: (() => void) | undefined
    const abortRace = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([view.call(name, args, signal), abortRace])
    } catch (error) {
      if (signal.aborted || view.isUnsettled?.()) {
        if (slot.view === view) slot.view = undefined
        await view.close()
        throw error
      }
      if (view.origin && (view.blockedNavigation || (error instanceof Error && /ERR_BLOCKED_BY_CLIENT/.test(error.message)))) {
        view.blockedNavigation = false
        enforceViewOrigin(view)
        throw new Error(t('main.browser.origin.changed'))
      }
      throw error
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  async function captureSnapshot(slot: Slot, view: View, signal: AbortSignal, mcpArgs: Args = {}, offset = 0): Promise<string> {
    const fullPage = mcpArgs.target === undefined && mcpArgs.depth === undefined
    if (offset > 0 && fullPage && view.lastSnapshot !== undefined) {
      enforceViewOrigin(view)
      return sliceSnapshot(view.lastSnapshot, offset)
    }
    const raw = await callView(slot, view, 'browser_snapshot', mcpArgs, signal)
    enforceViewOrigin(view)
    view.lastSnapshot = fullPage ? raw.slice(0, MAX_CACHED_OUTPUT) : undefined
    return sliceSnapshot(raw, offset)
  }

  type ResolvedAccount = ReturnType<ReturnType<typeof createBrowserAccounts>['resolve']>

  async function createView(account: string | null, resolved: ResolvedAccount | null, signal: AbortSignal): Promise<View> {
    const origin = resolved ? resolved.origin : null
    const accountSealed = resolved ? resolved.sealed : null
    const browser = await backgroundBrowser()
    signal.throwIfAborted()
    const context = await browser.newContext({ storageState: resolved?.state, acceptDownloads: false })
    const stateHolder = { blockedNavigation: false }
    try {
      if (origin) {
        const markBlocked = () => { stateHolder.blockedNavigation = true }
        if (typeof context.on === 'function') {
          context.on('page', page => { void ensurePageRedirectGuard(context, page, origin, markBlocked) })
        }
        await context.route('**/*', async route => {
          const request = route.request()
          // Keep the approved account on its own site. Subresources and embedded frames may use a CDN or IdP.
          if (!request.isNavigationRequest()) return route.continue()
          let targetPage: Page | null = null
          try {
            const frame = request.frame()
            if (frame.parentFrame()) return route.continue()
            targetPage = frame.page()
          } catch { /* Treat an unassigned popup navigation as top-level. */ }
          if (!sameAccountSite(request.url(), origin)) {
            markBlocked()
            return route.abort('blockedbyclient')
          }
          if (typeof context.newCDPSession === 'function') {
            if (!targetPage || !(await ensurePageRedirectGuard(context, targetPage, origin, markBlocked))) {
              markBlocked()
              return route.abort('blockedbyclient')
            }
          }
          return route.continue()
        })
      }
      const mcp = await connectMcp(context, signal)
      if (origin) {
        const markBlocked = () => { stateHolder.blockedNavigation = true }
        await Promise.all(context.pages().filter(page => !page.isClosed()).map(page => ensurePageRedirectGuard(context, page, origin, markBlocked)))
      }
      return {
        ...mcp,
        context,
        account,
        accountSealed,
        origin,
        get blockedNavigation() { return stateHolder.blockedNavigation },
        set blockedNavigation(v: boolean) { stateHolder.blockedNavigation = v },
      }
    } catch (error) {
      await context.close().catch(() => undefined)
      throw error
    }
  }

  async function open(slot: Slot, url: URL, account: string | null, signal: AbortSignal) {
    const resolved = account ? accounts.resolve(url.origin, account) : null
    if (resolved && !sameAccountSite(url, resolved.origin)) throw new Error(t('main.browser.origin.changed'))
    const canReuse = Boolean(
      slot.view
      && slot.view.account === account
      && slot.view.accountSealed === (resolved?.sealed ?? null)
      && (resolved ? (slot.view.origin !== null && sameAccountSite(url, slot.view.origin)) : slot.view.origin === null)
      && slot.view.context.browser()?.isConnected()
      && slot.view.context.pages().some(page => !page.isClosed())
      && !slot.view.context.pages().some(page => !page.isClosed() && page.url().startsWith('chrome-error:')),
    )
    if (!canReuse) {
      const previous = slot.view
      slot.view = undefined
      await previous?.close()
      slot.view = await createView(account, resolved, signal)
      await evictIdleViewsIfNeeded(slot)
    }
    let view = slot.view!
    view.lastSnapshot = undefined
    view.blockedNavigation = false
    let navOut: string
    try {
      navOut = await callView(slot, view, 'browser_navigate', { url: url.href }, signal)
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (!canReuse || signal.aborted || !/modal state|has been closed/i.test(message)) {
        if (view.context.pages().some(page => !page.isClosed() && page.url().startsWith('chrome-error:')) || message === t('main.browser.origin.changed')) {
          if (slot.view === view) slot.view = undefined
          await view.close()
        }
        throw error
      }
      // Self-heal only when the reused tab had an unhandled modal or closed state prior to navigating.
      if (slot.view === view) slot.view = undefined
      await view.close()
      view = await createView(account, resolved, signal)
      slot.view = view
      navOut = await callView(slot, view, 'browser_navigate', { url: url.href }, signal)
    }
    enforceViewOrigin(view)
    if (hasModalState(navOut)) return truncateOutput(navOut)
    return captureSnapshot(slot, view, signal)
  }

  async function trimExcessTabs(view: View, signal: AbortSignal) {
    while (!signal.aborted) {
      const openPages = view.context.pages().filter(page => !page.isClosed())
      if (openPages.length <= MAX_TABS_PER_VIEW) break
      const before = openPages.length
      let failed = false
      await openPages[0]!.close().catch(() => { failed = true })
      if (failed || view.context.pages().filter(page => !page.isClosed()).length >= before) break
    }
  }

  async function adoptPopupIfOpened(slot: Slot, view: View, beforePages: ReadonlySet<Page>, signal: AbortSignal) {
    const pagesNow = view.context.pages()
    const popup = pagesNow.findLast(page => !beforePages.has(page) && !page.isClosed())
    if (!popup) return
    await popup.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => undefined)
    if (popup.isClosed()) return
    if (view.origin && !sameAccountSite(popup.url(), view.origin)) {
      await popup.close().catch(() => undefined)
      throw new Error(t('main.browser.origin.changed'))
    }
    const index = view.context.pages().indexOf(popup)
    if (index >= 0) await callView(slot, view, 'browser_tabs', { action: 'select', index }, signal)
    await trimExcessTabs(view, signal)
  }

  async function run(slot: Slot, request: BrowserRequest, signal: AbortSignal, confirmLogin: ConfirmLogin): Promise<string> {
    signal.throwIfAborted()
    slot.lastUsed = ++tick
    switch (request.tool) {
      case 'browser_accounts': {
        const entries = accounts.list()
        return entries.length ? entries.map(({ origin, name }) => `${name} — ${origin}`).join('\n') : t('main.browser.accounts.empty')
      }
      case 'browser_login': {
        const url = webUrl(request.args.url)
        const account = accountName(request.args.account)
        const browser = await launch(false)
        const cancel = () => { void browser.close().catch(() => undefined) }
        const disconnected = new AbortController()
        browser.once('disconnected', () => disconnected.abort())
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          const context = await browser.newContext({ acceptDownloads: false })
          const page = await context.newPage()
          await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: launchTimeoutMs })
          signal.throwIfAborted()
          const approvalSignal = AbortSignal.any([signal, disconnected.signal])
          let instructions: string | undefined
          for (let attempt = 0; attempt < MAX_LOGIN_ORIGIN_RETRIES; attempt += 1) {
            const approved = await confirmLogin(url.origin, account, approvalSignal, instructions)
            signal.throwIfAborted()
            if (!approved || disconnected.signal.aborted) return t('main.browser.login.unsaved')
            const matchedPage = await waitForAuthorizedPage(context, url.origin, approvalSignal)
            signal.throwIfAborted()
            if (disconnected.signal.aborted) return t('main.browser.login.unsaved')
            if (matchedPage) {
              const savedOrigin = new URL(matchedPage.url()).origin
              const state = await context.storageState({ indexedDB: true })
              approvalSignal.throwIfAborted()
              if (accounts.save(savedOrigin, account, state)) {
                for (const existing of tasks.values()) {
                  if (existing.view?.account === account && existing.view.origin && sameAccountSite(savedOrigin, existing.view.origin)) {
                    existing.view.accountSealed = ''
                  }
                }
                return t('main.browser.login.saved', { origin: savedOrigin, account })
              }
            }
            instructions = t('main.browser.login.origin', { origin: url.origin })
          }
          throw new Error(t('main.browser.login.origin', { origin: url.origin }))
        } finally {
          signal.removeEventListener('abort', cancel)
          await browser.close().catch(() => undefined)
        }
      }
      case 'browser_open': return open(slot, webUrl(request.args.url), request.args.account ? accountName(request.args.account) : null, signal)
    }

    const view = slot.view
    if (!view || !view.context.browser()?.isConnected()) {
      slot.view = undefined
      await view?.close()
      throw new Error(t('main.browser.open.first'))
    }
    view.blockedNavigation = false

    if (request.tool === 'browser_snapshot') {
      const { target, depth, offset } = request.args
      const mcpArgs: Args = {
        ...(target !== undefined ? { target: normalizeTarget(target) } : {}),
        ...(depth !== undefined ? { depth } : {}),
      }
      return captureSnapshot(slot, view, signal, mcpArgs, offset ?? 0)
    }

    if (request.tool === 'browser_find') {
      const maxResults = Math.min(MAX_FIND_MAX_RESULTS, Math.max(1, request.args.maxResults ?? DEFAULT_FIND_MAX_RESULTS))
      const out = await callView(slot, view, 'browser_find', { text: request.args.text, maxResults }, signal)
      enforceViewOrigin(view)
      return truncateOutput(out)
    }

    if (request.tool === 'browser_wait_for') {
      const out = await callView(slot, view, 'browser_wait_for', request.args, signal)
      enforceViewOrigin(view)
      return hasModalState(out) ? truncateOutput(out) : captureSnapshot(slot, view, signal)
    }

    if (request.tool === 'browser_tabs') {
      const { action, index, url } = request.args
      if (action === 'new' && view.context.pages().filter(page => !page.isClosed()).length >= MAX_TABS_PER_VIEW) {
        throw new Error(t('main.browser.tabs.limit'))
      }
      let normalizedUrl: string | undefined
      if (url !== undefined) {
        const parsed = webUrl(url)
        if (view.origin && !sameAccountSite(parsed, view.origin)) throw new Error(t('main.browser.origin.changed'))
        normalizedUrl = parsed.href
      }
      view.lastSnapshot = undefined
      const out = await callView(slot, view, 'browser_tabs', {
        action,
        ...(index !== undefined ? { index } : {}),
        ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
      }, signal)
      enforceViewOrigin(view)
      if (action === 'list' || view.context.pages().length === 0 || hasModalState(out)) return truncateOutput(out)
      return captureSnapshot(slot, view, signal)
    }

    view.lastSnapshot = undefined
    const beforePages = new Set(view.context.pages())
    let mcpArgs: Args = request.args
    if ('target' in request.args && typeof request.args.target === 'string') {
      mcpArgs = { ...request.args, target: normalizeTarget(request.args.target) }
    } else if (request.tool === 'browser_fill_form') {
      mcpArgs = {
        fields: request.args.fields.map(field => ({ ...field, target: normalizeTarget(field.target) })),
      }
    }
    const out = await callView(slot, view, request.tool, mcpArgs, signal)
    await adoptPopupIfOpened(slot, view, beforePages, signal)
    enforceViewOrigin(view)
    if (hasModalState(out)) return truncateOutput(out)
    return captureSnapshot(slot, view, signal)
  }

  async function close(sessionId: string) {
    const slot = tasks.get(sessionId)
    if (!slot) return
    slot.closed = true
    for (const controller of slot.pending.values()) controller.abort()
    await slot.tail.catch(() => undefined)
    const view = slot.view
    slot.view = undefined
    await view?.close()
    if (tasks.get(sessionId) === slot) tasks.delete(sessionId)
    closeIdleBackgroundIfUnused()
  }

  return {
    execute(request: BrowserRequest, confirmLogin: ConfirmLogin) {
      if (disposing) return Promise.reject(new Error(t('main.browser.task.only')))
      const { sessionId, callId } = request
      let slot = tasks.get(sessionId)
      if (!slot) {
        slot = { tail: Promise.resolve(), closed: false, pending: new Map(), lastUsed: ++tick }
        tasks.set(sessionId, slot)
      }
      if (slot.closed || slot.pending.has(callId)) return Promise.reject(new Error(t('main.browser.invalid')))
      const owner = slot
      const controller = new AbortController()
      owner.pending.set(callId, controller)
      const action = owner.tail.then(() => run(owner, request, controller.signal, confirmLogin))
      owner.tail = action.catch(() => undefined)
      return action.finally(() => {
        owner.pending.delete(callId)
        if (!owner.closed && !owner.view && owner.pending.size === 0 && tasks.get(sessionId) === owner) {
          tasks.delete(sessionId)
        }
        closeIdleBackgroundIfUnused()
      })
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
