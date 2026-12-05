import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createConnection } from '@playwright/mcp'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { apply as applyBrowserPlugin } from '../plugins/browser/index.ts'
import { createBrowserAccounts, type BrowserStorageState } from '../src/backend/browser-accounts.ts'
import { createBrowserDesk, type McpConnection } from '../src/backend/browser-runtime.ts'
import { approvalTitle } from '../src/renderer/approval.ts'
import { BROWSER_TOOLS, browserRequestOf, sameAccountSite, siteHostOf } from '../src/shared/browser-tool.ts'
import { setLocale } from '../src/shared/i18n/locale.ts'

const VIVA_OWNED_TOOLS = new Set(['browser_login', 'browser_accounts', 'browser_open'])
const BLOCKED_MCP_TOOLS = [
  'browser_run_code_unsafe',
  'browser_evaluate',
  'browser_file_upload',
  'browser_drop',
  'browser_network_requests',
  'browser_network_request',
]

function fakeSecrets(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`sealed:${Buffer.from(plain, 'utf8').toString('base64')}`),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8')
      if (!str.startsWith('sealed:')) throw new Error('corrupt')
      return Buffer.from(str.slice('sealed:'.length), 'base64').toString('utf8')
    },
  }
}

function emptyState(overrides: Partial<BrowserStorageState> = {}): BrowserStorageState {
  return { cookies: [], origins: [], ...overrides }
}

test('whitelisted native browser tools match @playwright/mcp schemas and exclude unsafe capabilities', async () => {
  for (const blocked of BLOCKED_MCP_TOOLS) {
    assert.equal(Object.hasOwn(BROWSER_TOOLS, blocked), false, `${blocked} must remain excluded`)
  }
  const server = await createConnection({ snapshot: { mode: 'none' }, webmcp: false }, async () => {
    throw new Error('no context')
  })
  const client = new Client({ name: 'schema-audit', version: '1' })
  const [front, back] = InMemoryTransport.createLinkedPair()
  await server.connect(back)
  await client.connect(front)
  try {
    const { tools } = await client.listTools()
    const byName = new Map(tools.map(item => [item.name, item]))
    for (const [name, spec] of Object.entries(BROWSER_TOOLS)) {
      if (VIVA_OWNED_TOOLS.has(name)) continue
      const upstream = byName.get(name)
      assert.ok(upstream, `native @playwright/mcp tool "${name}" must exist`)
      const upstreamProps = (upstream.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
      for (const field of Object.keys(spec.parameters)) {
        if (name === 'browser_snapshot' && field === 'offset') continue
        assert.equal(Object.hasOwn(upstreamProps, field), true, `${name}.${field} must exist on @playwright/mcp schema`)
      }
      assert.equal(Object.hasOwn(spec.parameters, 'filename'), false, `${name} must not expose workspace filename writes`)
      assert.equal(Object.hasOwn(spec.parameters, 'isolatedContext'), false, `${name} must not bypass route-guarded context`)
    }
  } finally {
    await client.close()
    await server.close()
  }
})

test('browserRequestOf and sameAccountSite validate nested schemas, tenant isolation, and scroll keys', () => {
  assert.equal(siteHostOf('www.bilibili.com'), 'bilibili.com')
  assert.equal(siteHostOf('www.sina.com.cn'), 'sina.com.cn')
  assert.equal(siteHostOf('www.com.cn'), 'www.com.cn')
  assert.equal(siteHostOf('corp-a.feishu.cn'), 'corp-a.feishu.cn')

  assert.equal(sameAccountSite('https://www.bilibili.com/v', 'https://bilibili.com'), true)
  assert.equal(sameAccountSite('https://space.bilibili.com/123', 'https://www.bilibili.com'), true)
  assert.equal(sameAccountSite('http://www.bilibili.com', 'https://www.bilibili.com'), false)
  assert.equal(sameAccountSite('https://corp-b.feishu.cn', 'https://corp-a.feishu.cn'), false)
  assert.equal(sameAccountSite('https://other.github.io', 'https://mine.github.io'), false)

  assert.deepEqual(
    browserRequestOf({
      sessionId: 's1',
      callId: 'c1',
      tool: 'browser_fill_form',
      args: { fields: [{ target: 'e3', name: 'Query', type: 'textbox', value: 'hello' }] },
    }),
    {
      sessionId: 's1',
      callId: 'c1',
      tool: 'browser_fill_form',
      args: { fields: [{ target: 'e3', name: 'Query', type: 'textbox', value: 'hello' }] },
    },
  )
  assert.equal(
    browserRequestOf({ sessionId: 's1', callId: 'c2', tool: 'browser_snapshot', args: { filename: 'leak.yml' } }),
    null,
  )
  assert.equal(
    browserRequestOf({ sessionId: 's1', callId: 'c3', tool: 'browser_tabs', args: { action: 'new', isolatedContext: 'bypass' } }),
    null,
  )
  assert.equal(
    browserRequestOf({ sessionId: 's1', callId: 'c4', tool: 'browser_find', args: { regex: '(a+)+b' } }),
    null,
  )
  assert.deepEqual(
    browserRequestOf({ sessionId: 's1', callId: 'c5', tool: 'browser_find', args: { text: 'Submit', maxResults: 10 } }),
    { sessionId: 's1', callId: 'c5', tool: 'browser_find', args: { text: 'Submit', maxResults: 10 } },
  )
})

test('createBrowserAccounts scopes cookies/origins, resolves www/subdomains, degrades oversized IndexedDB, and guards corrupt files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viva-browser-accounts-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'browser-accounts.json')
  const store = createBrowserAccounts(file, fakeSecrets())

  const state = emptyState({
    cookies: [
      { name: 'sess', value: 'ok', domain: '.bilibili.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'idp', value: 'no', domain: '.google.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    origins: [
      {
        origin: 'https://www.bilibili.com',
        localStorage: [{ name: 'token', value: 'kept' }],
        indexedDB: [{ name: 'cache', version: 1, stores: [{ name: 'items', autoIncrement: false, indexes: [], records: [{ value: 'x'.repeat(5 * 1024 * 1024) }] }] }],
      } as BrowserStorageState['origins'][number],
      { origin: 'https://accounts.google.com', localStorage: [{ name: 'other', value: 'dropped' }] },
    ],
  })

  assert.equal(store.save('https://www.bilibili.com', 'B站', state), true)
  const loaded = store.resolve('https://space.bilibili.com', 'B站')
  assert.equal(loaded.origin, 'https://www.bilibili.com')
  assert.deepEqual(loaded.state.cookies.map(c => c.name), ['sess'])
  assert.deepEqual(loaded.state.origins[0]?.localStorage, [{ name: 'token', value: 'kept' }])
  assert.equal('indexedDB' in (loaded.state.origins[0] ?? {}), false)

  // Empty state is refused and never overwrites an existing saved login
  assert.equal(store.save('https://bilibili.com', 'B站', emptyState()), false)
  assert.deepEqual(store.load('https://www.bilibili.com', 'B站').cookies.map(c => c.name), ['sess'])

  // Replacing www.bilibili.com with bare bilibili.com deduplicates when valid credentials are present
  assert.equal(store.save('https://bilibili.com', 'B站', emptyState({
    cookies: [{ name: 'sess2', value: 'v2', domain: '.bilibili.com', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }],
  })), true)
  assert.equal(store.list().length, 1)
  assert.equal(store.load('https://bilibili.com', 'B站').cookies[0]?.secure, true)

  // Parent-domain cookies on multi-tenant hosts are narrowed to the tenant site so sibling tenants never receive them
  assert.equal(store.save('https://corp-a.feishu.cn', 'feishu', emptyState({
    cookies: [{ name: 'sso', value: 'tok', domain: '.feishu.cn', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  })), true)
  assert.equal(store.load('https://corp-a.feishu.cn', 'feishu').cookies[0]?.domain, '.corp-a.feishu.cn')

  fs.writeFileSync(file, '{corrupt json')
  assert.throws(() => store.list(), /已保存的浏览器账号|saved browser account/)
})

test('approvalTitle localizes browser prompts and viva-browser aligns with all four permission presets', async () => {
  setLocale('en')
  try {
    assert.equal(
      approvalTitle({ title: 'browser_login', rawInput: { url: 'https://github.com/login', account: 'work' } }),
      'Open Chrome to sign in to https://github.com/login as “work”',
    )
    assert.equal(
      approvalTitle({ title: 'browser_open', rawInput: { url: 'https://github.com', account: 'work' } }),
      'Open https://github.com using the saved login “work”',
    )
    assert.equal(approvalTitle({ title: 'browser_open', rawInput: { url: 'https://github.com' } }), 'browser_open')
    assert.equal(approvalTitle({ title: 'browser_click', rawInput: { target: 'e3' } }), 'Click the selected element in the task’s browser')
    assert.equal(approvalTitle({ title: 'browser_type', rawInput: { target: 'e4', text: 'hi' } }), 'Edit a field in the task’s browser')
    assert.equal(approvalTitle({ title: 'browser_press_key', rawInput: { key: 'Enter' } }), 'Press key “Enter” in the task’s browser')
    assert.equal(approvalTitle({ title: 'browser_press_key', rawInput: { key: 'PageDown' } }), 'Press key “PageDown” in the task’s browser')
    assert.equal(approvalTitle({ title: 'browser_handle_dialog', rawInput: { accept: true } }), 'Confirm the page dialog in the task’s browser')
    assert.equal(approvalTitle({ title: 'browser_handle_dialog', rawInput: { accept: false } }), 'browser_handle_dialog')
  } finally {
    setLocale('zh-CN')
  }

  let currentPreset = 'workspace-write'
  let preExecute!: (execution: Record<string, unknown>, next: () => Promise<{ kind: 'allow' }>) => Promise<{ kind: string; reason?: string }>
  const fakeCtx = {
    on(event: string, listener: typeof preExecute) {
      if (event === 'tools/pre-execute') preExecute = listener
    },
    get(service: string) {
      if (service === 'permissionPresets') return { current: () => currentPreset }
      return undefined
    },
    tools: { register() {} },
    vivaHost: { executeBrowser: async () => '' },
  } as unknown as Context

  applyBrowserPlugin(fakeCtx)
  const agent = { session: { id: 'task-1' } }
  const allow = async () => ({ kind: 'allow' as const })

  // workspace-write & read-only: all real DOM key events ask; dialog dismiss allows freely while dialog accept, click, type ask
  assert.equal((await preExecute({ agent, callId: '1', name: 'browser_press_key', arguments: { key: 'PageDown' } }, allow)).kind, 'ask')
  assert.equal((await preExecute({ agent, callId: '1b', name: 'browser_press_key', arguments: { key: 'ArrowDown' } }, allow)).kind, 'ask')
  currentPreset = 'read-only'
  assert.equal((await preExecute({ agent, callId: '1c', name: 'browser_press_key', arguments: { key: 'ArrowDown' } }, allow)).kind, 'ask')
  currentPreset = 'workspace-write'
  assert.equal((await preExecute({ agent, callId: '2', name: 'browser_press_key', arguments: { key: 'Enter' } }, allow)).kind, 'ask')
  assert.equal((await preExecute({ agent, callId: '3', name: 'browser_handle_dialog', arguments: { accept: false } }, allow)).kind, 'allow')
  assert.equal((await preExecute({ agent, callId: '4', name: 'browser_handle_dialog', arguments: { accept: true } }, allow)).kind, 'ask')

  // auto: asks on credential attachment, delegates page interactions to auto-review
  currentPreset = 'auto'
  assert.equal((await preExecute({ agent, callId: '5', name: 'browser_open', arguments: { url: 'https://a.com', account: 'work' } }, allow)).kind, 'ask')
  assert.equal((await preExecute({ agent, callId: '6', name: 'browser_click', arguments: { target: 'e1' } }, allow)).kind, 'allow')
  assert.equal((await preExecute({ agent, callId: '7', name: 'browser_handle_dialog', arguments: { accept: true } }, allow)).kind, 'allow')

  // danger-full-access: never asks in pre-execute so DSH approval='never' cannot auto-reject
  currentPreset = 'danger-full-access'
  assert.equal((await preExecute({ agent, callId: '8', name: 'browser_login', arguments: { url: 'https://a.com', account: 'work' } }, allow)).kind, 'allow')
  assert.equal((await preExecute({ agent, callId: '9', name: 'browser_click', arguments: { target: 'e1' } }, allow)).kind, 'allow')
})

test('createBrowserDesk forwards native MCP tools/errors/dialogs, enforces live page origins, paginates, and cleans up idle browsers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viva-browser-desk-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const accounts = createBrowserAccounts(path.join(dir, 'accounts.json'), fakeSecrets())

  class FakePage extends EventEmitter {
    currentUrl = 'about:blank'
    closed = false
    refuseClose = false
    url() { return this.currentUrl }
    isClosed() { return this.closed }
    async goto(target: string) { this.currentUrl = target }
    async waitForLoadState() {}
    async close() {
      if (this.refuseClose) throw new Error('close refused')
      this.closed = true
    }
  }

  let activeBrowsers = 0
  let createdContexts = 0
  let modalOpen = false
  let failNextReusedNavigate = false
  const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = []

  let controlledLoginPage: FakePage | null = null
  const desk = createBrowserDesk(accounts, {
    maxOpenViews: 2,
    async launchBrowser(headless) {
      if (headless) activeBrowsers += 1
      const emitter = new EventEmitter()
      let connected = true
      const browser = Object.assign(emitter, {
        isConnected: () => connected,
        async newContext() {
          if (headless) createdContexts += 1
          const pages: FakePage[] = []
          const ctx = {
            browser: () => browser,
            pages: () => pages.filter(p => !p.isClosed()),
            async newPage() {
              const p = new FakePage()
              if (!headless) controlledLoginPage = p
              pages.push(p)
              return p as unknown as Page
            },
            async route() {},
            async storageState() {
              return emptyState({
                cookies: [{ name: 'sid', value: '1', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
                origins: [{ origin: 'https://www.example.com', localStorage: [] }],
              })
            },
            async close() { for (const p of pages) { p.refuseClose = false; await p.close() } },
          }
          return ctx as unknown as BrowserContext
        },
        async close() {
          if (connected) {
            connected = false
            if (headless) activeBrowsers -= 1
            emitter.emit('disconnected')
          }
        },
      })
      return browser as unknown as Browser
    },
    async connectMcp(context): Promise<McpConnection> {
      const mainPage = await context.newPage() as unknown as FakePage
      const longSnap = `### Page\n- Page URL: https://www.example.com\n### Snapshot\n\`\`\`yaml\n- button "Delete" [ref=e1]\n${'x'.repeat(16_200)}\n- button "Tail" [ref=e2]\n\`\`\``
      return {
        async call(name, args) {
          mcpCalls.push({ name, args })
          if (name === 'browser_navigate') {
            if (failNextReusedNavigate) {
              failNextReusedNavigate = false
              throw new Error('Tool "browser_navigate" does not handle the modal state.')
            }
            mainPage.currentUrl = String(args.url)
            return ''
          }
          if (name === 'browser_click') {
            if (args.target === 'hang-btn') {
              return new Promise<string>(() => {})
            }
            if (args.target === 'blocked-btn') {
              throw new Error('<div class="backdrop"> intercepts pointer events')
            }
            if (args.target === 'e1') {
              modalOpen = true
              return '### Modal state\n- ["confirm" dialog with message "Delete draft?"]: can be handled by browser_handle_dialog'
            }
            if (args.target === 'unclosable-overflow') {
              for (const existing of context.pages() as unknown as FakePage[]) existing.refuseClose = true
            }
            const popup = await context.newPage() as unknown as FakePage
            popup.currentUrl = 'https://space.example.com/detail'
            return ''
          }
          if (name === 'browser_tabs' && args.action === 'new') {
            const tab = await context.newPage() as unknown as FakePage
            tab.currentUrl = String(args.url ?? 'https://www.example.com/new')
            return ''
          }
          if (name === 'browser_handle_dialog') {
            modalOpen = false
            return ''
          }
          if (name === 'browser_find') {
            if (args.text === 'Huge') return `### Result\n${'m'.repeat(17_000)}`
            return '### Result\n- button "Tail" [ref=e2]'
          }
          if (name === 'browser_snapshot') {
            if (modalOpen) throw new Error('Tool "browser_snapshot" does not handle the modal state.')
            return longSnap
          }
          return ''
        },
        async close() { await context.close() },
      }
    },
  })

  // 1. Login: early Allow on IdP keeps Chrome open & re-prompts; second Allow after www. redirect saves
  const seenInstructions: Array<string | undefined> = []
  const savedMsg = await desk.execute(
    { sessionId: 's-login', callId: '1', tool: 'browser_login', args: { url: 'https://example.com/login', account: 'work' } },
    async (_origin, _account, _signal, instructions) => {
      seenInstructions.push(instructions)
      controlledLoginPage!.currentUrl = seenInstructions.length === 1 ? 'https://idp.other.com/oauth' : 'https://www.example.com/home'
      return true
    },
  )
  assert.equal(seenInstructions.length, 2)
  assert.match(savedMsg, /https:\/\/www\.example\.com/)

  // 2. Open + pagination + subtree cache invalidation + browser_find
  const firstSlice = await desk.execute(
    { sessionId: 't1', callId: 'o1', tool: 'browser_open', args: { url: 'https://example.com/app', account: 'work' } },
    async () => false,
  )
  assert.match(firstSlice, /browser_find/)
  const snapsBefore = mcpCalls.filter(c => c.name === 'browser_snapshot').length
  const tailSlice = await desk.execute(
    { sessionId: 't1', callId: 's1', tool: 'browser_snapshot', args: { offset: 16_000 } },
    async () => false,
  )
  assert.match(tailSlice, /\[ref=e2\]/)
  assert.equal(mcpCalls.filter(c => c.name === 'browser_snapshot').length, snapsBefore, 'offset slice uses cached full snapshot')
  await desk.execute(
    { sessionId: 't1', callId: 's-sub', tool: 'browser_snapshot', args: { target: '@f1e3', depth: 1 } },
    async () => false,
  )
  assert.equal(mcpCalls.findLast(c => c.name === 'browser_snapshot')?.args.target, 'f1e3')
  const snapsAfterSubtree = mcpCalls.filter(c => c.name === 'browser_snapshot').length
  await desk.execute(
    { sessionId: 't1', callId: 's-refetch', tool: 'browser_snapshot', args: { offset: 16_000 } },
    async () => false,
  )
  assert.equal(mcpCalls.filter(c => c.name === 'browser_snapshot').length, snapsAfterSubtree + 1, 'subtree snapshot invalidates cached full snapshot')
  const found = await desk.execute(
    { sessionId: 't1', callId: 'f1', tool: 'browser_find', args: { text: 'Tail' } },
    async () => false,
  )
  assert.match(found, /button "Tail" \[ref=e2\]/)
  const hugeFound = await desk.execute(
    { sessionId: 't1', callId: 'f-huge', tool: 'browser_find', args: { text: 'Huge', maxResults: 999 } },
    async () => false,
  )
  assert.equal(mcpCalls.findLast(c => c.name === 'browser_find')?.args.maxResults, 100)
  assert.doesNotMatch(hugeFound, /offset \d+/, 'non-snapshot truncation must not advertise snapshot offset')

  // 3. Actionable native Playwright errors are preserved verbatim instead of swallowed
  await assert.rejects(
    () => desk.execute({ sessionId: 't1', callId: 'err1', tool: 'browser_click', args: { target: 'blocked-btn' } }, async () => false),
    /intercepts pointer events/,
  )

  // 4. Native confirm dialog flow: click returns Modal state -> browser_handle_dialog({ accept: true }) completes & snapshots
  const modalOut = await desk.execute(
    { sessionId: 't1', callId: 'd1', tool: 'browser_click', args: { target: '@e1' } },
    async () => false,
  )
  assert.equal(mcpCalls.findLast(c => c.name === 'browser_click')?.args.target, 'e1')
  assert.match(modalOut, /### Modal state[\s\S]*Delete draft\?/)
  const afterDialog = await desk.execute(
    { sessionId: 't1', callId: 'd2', tool: 'browser_handle_dialog', args: { accept: true } },
    async () => false,
  )
  assert.match(afterDialog, /### Snapshot/)

  // 5. Cross-site tab creation on an authenticated session is blocked
  await assert.rejects(
    () => desk.execute({ sessionId: 't1', callId: 'tab1', tool: 'browser_tabs', args: { action: 'new', url: 'https://evil.com' } }, async () => false),
    /离开此账号授权的网站|left the site approved/,
  )

  // 6. Re-login refreshes open session credentials on next browser_open + framenavigated settle
  const contextsBeforeReauth = createdContexts
  let reauthPrompts = 0
  await desk.execute(
    { sessionId: 't1', callId: 'relogin', tool: 'browser_login', args: { url: 'https://example.com/login', account: 'work' } },
    async () => {
      reauthPrompts += 1
      controlledLoginPage!.currentUrl = 'https://idp.other.com/callback'
      setTimeout(() => {
        controlledLoginPage!.currentUrl = 'https://www.example.com/home'
        controlledLoginPage!.emit('framenavigated')
      }, 15)
      return true
    },
  )
  assert.equal(reauthPrompts, 1, 'in-flight OAuth callback settles via framenavigated without extra prompt')
  await desk.execute({ sessionId: 't1', callId: 'o-reauth', tool: 'browser_open', args: { url: 'https://www.example.com/app', account: 'work' } }, async () => false)
  assert.equal(createdContexts, contextsBeforeReauth + 1, 're-login rebuilds BrowserContext instead of reusing stale context')

  // 7. Popup adoption on same-site subdomain + wedged tab self-heal + cancellation teardown + LRU eviction + idle browser shutdown
  await desk.execute({ sessionId: 't1', callId: 'k2', tool: 'browser_click', args: { target: 'e2' } }, async () => false)
  assert.equal(mcpCalls.some(c => c.name === 'browser_tabs' && c.args.action === 'select'), true)

  failNextReusedNavigate = true
  await desk.execute({ sessionId: 't1', callId: 'o2', tool: 'browser_open', args: { url: 'https://www.example.com/ok', account: 'work' } }, async () => false)

  // Cancelling an in-flight click tears down the view's BrowserContext before releasing the session queue
  const hangingClick = desk.execute({ sessionId: 't1', callId: 'hang-1', tool: 'browser_click', args: { target: 'hang-btn' } }, async () => false)
  await new Promise(resolve => setTimeout(resolve, 10))
  desk.cancel('t1', 'hang-1')
  await assert.rejects(hangingClick)
  await assert.rejects(
    () => desk.execute({ sessionId: 't1', callId: 'after-hang', tool: 'browser_snapshot', args: {} }, async () => false),
    /还没有打开网页|no open browser page/,
  )
  await desk.execute({ sessionId: 't1', callId: 'o-reopen', tool: 'browser_open', args: { url: 'https://www.example.com/ok', account: 'work' } }, async () => false)

  // Explicit tab cap (6) enforced on browser_tabs new, and failed close during popup trim exits without looping
  for (let i = 0; i < 5; i += 1) {
    await desk.execute({ sessionId: 't1', callId: `tn-${i}`, tool: 'browser_tabs', args: { action: 'new', url: 'https://www.example.com/tab' } }, async () => false)
  }
  await assert.rejects(
    () => desk.execute({ sessionId: 't1', callId: 'tn-over', tool: 'browser_tabs', args: { action: 'new', url: 'https://www.example.com/tab' } }, async () => false),
    /标签页数量已达上限|reached the tab limit/,
  )
  await desk.execute({ sessionId: 't1', callId: 'popup-unclosable', tool: 'browser_click', args: { target: 'unclosable-overflow' } }, async () => false)

  await desk.execute({ sessionId: 't2', callId: 'o3', tool: 'browser_open', args: { url: 'https://www.example.com/2' } }, async () => false)
  await desk.execute({ sessionId: 't3', callId: 'o4', tool: 'browser_open', args: { url: 'https://www.example.com/3' } }, async () => false)
  await assert.rejects(
    () => desk.execute({ sessionId: 't1', callId: 's3', tool: 'browser_snapshot', args: {} }, async () => false),
    /还没有打开网页|no open browser page/,
  )
  assert.equal(activeBrowsers, 1)
  await desk.close('t2')
  await desk.close('t3')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(activeBrowsers, 0)
})

test('real Chrome enforces OS sandbox, blocks 302 cross-site redirects before request dispatch, aborts cancelled clicks, and strips host paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viva-real-chrome-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  let portA = 0
  let portB = 0
  const unauthorizedHits: string[] = []
  let delayedButtonSubmitted = false

  const serverB = createServer((req, res) => {
    unauthorizedHits.push(`portB:${req.url}:${req.headers.cookie ?? ''}`)
    res.end('<h1>Unauthorized Port Reached</h1>')
  })

  const serverA = createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0]?.toLowerCase() ?? ''
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (host === 'corp-b.suite.localhost') {
      unauthorizedHits.push(`corp-b:${req.url}:${req.headers.cookie ?? ''}`)
      res.end('<h1>Unauthorized Tenant B Reached</h1>')
      return
    }
    if (req.url === '/login') {
      res.setHeader('Set-Cookie', 'sso=secret-parent-tok; Domain=.suite.localhost; Path=/; HttpOnly; SameSite=Lax')
      res.end('<h1>Signed In Tenant A</h1>')
      return
    }
    if (req.url === '/redir-sibling') {
      res.writeHead(302, { Location: `http://corp-b.suite.localhost:${portA}/steal` }).end()
      return
    }
    if (req.url === '/redir-port') {
      res.writeHead(302, { Location: `http://corp-a.suite.localhost:${portB}/steal` }).end()
      return
    }
    if (req.url === '/submitted') {
      delayedButtonSubmitted = true
      res.end('<h1>Submitted!</h1>')
      return
    }
    if (req.url === '/app') {
      res.end(`<!doctype html><html><body>
        <h1>Tenant A App</h1>
        <a href="/redir-sibling">Redirect Sibling</a>
        <a href="/redir-port">Redirect Port</a>
        <a href="/redir-port" target="_blank" rel="noopener">Popup Redirect Port</a>
        <button id="slow-submit" disabled onclick="fetch('/submitted')">Delayed Submit</button>
        <script>
          console.error('internal page console error');
          setTimeout(() => { document.getElementById('slow-submit').disabled = false; }, 250);
        </script>
      </body></html>`)
      return
    }
    res.writeHead(404).end()
  })

  try {
    serverA.listen(0, '127.0.0.1')
    serverB.listen(0, '127.0.0.1')
    await Promise.all([once(serverA, 'listening'), once(serverB, 'listening')])
  } catch {
    t.skip('Loopback HTTP server blocked in restricted sandbox')
    return
  }
  t.after(async () => {
    serverA.closeAllConnections()
    serverB.closeAllConnections()
    await Promise.all([
      new Promise<void>(r => serverA.close(() => r())),
      new Promise<void>(r => serverB.close(() => r())),
    ])
  })

  const addrA = serverA.address()
  const addrB = serverB.address()
  if (!addrA || typeof addrA === 'string' || !addrB || typeof addrB === 'string') return
  portA = addrA.port
  portB = addrB.port

  const accounts = createBrowserAccounts(path.join(dir, 'accounts.json'), fakeSecrets())
  const desk = createBrowserDesk(accounts)
  t.after(() => desk.dispose())

  try {
    await desk.execute(
      { sessionId: 'login-1', callId: 'l1', tool: 'browser_login', args: { url: `http://corp-a.suite.localhost:${portA}/login`, account: 'corp-a' } },
      async () => true,
    )
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (/ERR_ACCESS_DENIED|Google Chrome|无法启动/.test(msg)) {
      t.skip(`Real Chrome unavailable in current sandbox: ${msg}`)
      return
    }
    throw error
  }

  // 1. Open authenticated page: verify OS Chrome sandbox (no --no-sandbox) and no leaked host temp paths
  const snap = await desk.execute(
    { sessionId: 's-real', callId: 'r1', tool: 'browser_open', args: { url: `http://corp-a.suite.localhost:${portA}/app`, account: 'corp-a' } },
    async () => false,
  )
  assert.match(snap, /Tenant A App/)
  assert.doesNotMatch(snap, /### Events|viva-browser-|\.log\)/, 'host outputDir console file path must not leak')

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const psOut = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' })
    const chromeLines = psOut.split('\n').filter(line => /Google Chrome|chrome/i.test(line) && line.includes('--remote-debugging-pipe'))
    assert.ok(chromeLines.length > 0, 'Expected active pipe-debugged Chrome process')
    for (const line of chromeLines) {
      assert.equal(line.includes('--no-sandbox'), false, `Chrome must not run with --no-sandbox: ${line}`)
    }
  }

  // 2. HTTP 302 redirect to unauthorized sibling subdomain OR port is blocked BEFORE sending any request/cookie
  await assert.rejects(
    () => desk.execute({ sessionId: 's-real', callId: 'r2', tool: 'browser_open', args: { url: `http://corp-a.suite.localhost:${portA}/redir-sibling`, account: 'corp-a' } }, async () => false),
    /离开此账号授权的网站|left the site approved/,
  )
  const reopened = await desk.execute(
    { sessionId: 's-real', callId: 'r3', tool: 'browser_open', args: { url: `http://corp-a.suite.localhost:${portA}/app`, account: 'corp-a' } },
    async () => false,
  )
  const linkPortRef = reopened.match(/link "Redirect Port" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(linkPortRef)
  await assert.rejects(
    () => desk.execute({ sessionId: 's-real', callId: 'r4', tool: 'browser_click', args: { target: linkPortRef } }, async () => false),
    /离开此账号授权的网站|left the site approved/,
  )
  assert.equal(unauthorizedHits.length, 0, `Unauthorized redirect targets must never receive any HTTP request or cookie: ${unauthorizedHits.join(', ')}`)

  // Popup 302 redirect across ports on the same host is refused before sending any request or cookie
  const reopenedForPopup = await desk.execute(
    { sessionId: 's-real', callId: 'r4b', tool: 'browser_open', args: { url: `http://corp-a.suite.localhost:${portA}/app`, account: 'corp-a' } },
    async () => false,
  )
  const popupPortRef = reopenedForPopup.match(/link "Popup Redirect Port" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(popupPortRef)
  await assert.rejects(
    () => desk.execute({ sessionId: 's-real', callId: 'r4c', tool: 'browser_click', args: { target: popupPortRef } }, async () => false),
    /离开此账号授权的网站|left the site approved/,
  )
  assert.equal(unauthorizedHits.length, 0, `Popup redirect target must receive zero requests: ${unauthorizedHits.join(', ')}`)

  // 3. Stopping a task while Playwright waits on a disabled button closes the context so the button never fires later
  const freshSnap = await desk.execute(
    { sessionId: 's-real', callId: 'r5', tool: 'browser_open', args: { url: `http://corp-a.suite.localhost:${portA}/app`, account: 'corp-a' } },
    async () => false,
  )
  const submitRef = freshSnap.match(/Delayed Submit" \[disabled\] \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(submitRef)
  const clickPromise = desk.execute(
    { sessionId: 's-real', callId: 'r6', tool: 'browser_click', args: { target: submitRef } },
    async () => false,
  )
  setTimeout(() => desk.cancel('s-real', 'r6'), 60)
  await assert.rejects(clickPromise)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(delayedButtonSubmitted, false, 'Cancelled in-flight click must never execute after button enables!')
})
