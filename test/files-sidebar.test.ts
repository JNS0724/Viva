import { createBrowserActions } from '../src/renderer/browser-actions.ts'
import { createTabsActions } from '../src/renderer/tabs-actions.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialState, reduce } from '../src/renderer/state.ts'
import { shouldRefreshTaskFiles } from '../src/renderer/files-state.ts'
import { createFilesActions } from '../src/renderer/files-actions.ts'
import { imagePixels } from '../src/renderer/image-budget.ts'
import { parseTable } from '../src/renderer/csv.ts'
import { withinTableBudget } from '../src/renderer/view/markdown-lexer.ts'
import { localReference, referenceParts } from '../src/renderer/view/markdown.ts'
import { MAX_REPLY_FILE_CHECKS, type FilePreview } from '../src/shared/file-preview.ts'

const page = (path: string, offset = 0, version = 'one'): FilePreview => ({
  path, name: path, offset, nextOffset: offset + 10, text: String(offset), kind: 'text', size: 100, version, openable: false,
})

function fixture() {
  let state: State = initialState
  let sync: ((before: State, after: State) => void) | undefined
  const dispatch = (action: Action) => {
    const before = state
    state = reduce(state, action)
    sync?.(before, state)
  }
  const watched: (string | null)[] = []
  const api = {
    resolveFile: async (path: string) => path,
    watchFile: async (path: string | null) => { watched.push(path) },
    previewFile: async (path: string, offset?: number) => page(path, offset),
  }
  const getState = () => state
  const actions = createFilesActions({ api: api as unknown as AgentApi, dispatch, getState, errorMessage: String })
  const tabs = createTabsActions({ files: actions, getState, dispatch, warn: () => {} })
  let choice: number | null = null
  const web = createBrowserActions({ ...tabs, dispatch, getState, api: api as unknown as AgentApi, leaveReader: actions.leaveReader,
    escape() {}, find() {}, refresh() {}, warn() {}, choose: async () => choice })
  sync = web.sync
  return { api, actions, dispatch, getState, watched, tabs, web, choose(id: number) { choice = id } }
}

test('terminal tabs survive file navigation and are cleared on workspace reset', async () => {
  const { createWorkDirActions } = await import('../src/renderer/workdir-actions.ts')
  const { dispatch, getState, actions, tabs, api } = fixture()
  dispatch({ type: 'terminal_open', id: 5 })
  await tabs.newTab()
  assert.equal(getState().files.terminal, null)
  await tabs.selectTab(1)
  assert.equal(getState().files.terminal, 5)
  await actions.selectFile('notes.txt')
  assert.equal(getState().files.terminal, null)
  assert.equal(getState().files.selected, 'notes.txt')
  const dirs = createWorkDirActions({ api: api as unknown as AgentApi, dispatch, getState, errorMessage: String, showToast() {} })
  await dirs.switchTo('/other')
  assert.equal(getState().workDir.confirm, '/other')
  dirs.cancelConfirm()
  await tabs.selectTab(1)
  assert.equal(getState().files.terminal, 5)
  actions.resetWorkspace()
  dispatch({ type: 'files_reset' })
  assert.equal(getState().files.terminal, null)
  assert.equal(getState().tabs.items.length, 1)
})

test('reopen restores only the bounded page group and position, changed targets fail before watch', async () => {
  const { dispatch, actions, getState, api, watched } = fixture()
  await actions.selectFile('a.txt')
  for (const offset of [10, 20, 30, 40]) dispatch({ type: 'files_previewed', preview: page('a.txt', offset) })
  dispatch({ type: 'files_position', top: 9700 })
  dispatch({ type: 'files_leave' })
  await actions.refreshPreview()
  const restored = getState().files
  assert.deepEqual(restored.pages.map(p => p.offset), [30, 40])
  assert.equal(restored.history[0].top, 9700)
  assert.deepEqual(restored.previous, [0])
  api.resolveFile = async () => 'different.txt'
  await actions.refreshPreview()
  assert.ok(getState().files.error)
  assert.equal(getState().files.loading, null)
  assert.ok(!watched.includes('different.txt'))
})

test('stale requests, changed pages, and navigation after back cannot overwrite the reader', async () => {
  const { api, actions, getState, dispatch } = fixture()
  let resolve!: (value: string) => void
  const pending = new Promise<string>(done => { resolve = done })
  api.resolveFile = path => path === 'old' ? pending : Promise.resolve(path)
  const old = actions.selectFile('old')
  for (let i = 0; i < 40; i++) await actions.selectFile('a.txt', String(i))
  resolve('old')
  await old
  assert.equal(getState().files.history.length, 30)
  assert.equal(getState().files.selected, 'a.txt')
  dispatch({ type: 'files_previewed', preview: page('a.txt', 10, 'two') })
  assert.equal(getState().files.updated, true)
  assert.equal(getState().files.pages.length, 1)
  await actions.browseTravel(-1)
  await actions.selectFile('a.txt', 'new')
  assert.equal(getState().files.history.at(-2)?.anchor, '38')
})

test('tab cap, reuse, bounded navigation, close and workspace invalidation', async () => {
  const { actions, tabs, watched, dispatch, getState } = fixture()
  for (let i = 0; i < 11; i++) await actions.selectFile(i + '.txt')
  assert.equal(getState().tabs.items.length, 10)
  assert.equal(getState().files.selected, '9.txt')
  assert(!watched.includes('10.txt'))
  await actions.selectFile('0.txt')
  assert.equal(getState().tabs.active, 1)
  dispatch({ type: 'files_position', top: 420 })
  await tabs.selectTab(10)
  assert(!JSON.stringify(getState().tabs.items).includes('preview'))
  await tabs.closeTab(10)
  assert.equal(getState().files.selected, '8.txt')
  await tabs.selectTab(1)
  assert.equal(getState().files.history[0].top, 420)
  await tabs.newTab()
  await tabs.newTab()
  assert.equal(getState().tabs.items.length, 10)
  assert.equal(getState().files.preview, null)
  for (let i = 10; i < 46; i++) {
    await actions.selectFile(i + '.txt')
    await tabs.closeTab(getState().tabs.active)
    await tabs.newTab()
  }
  assert.equal(getState().files.recent.length, 12)
  assert(getState().tabs.back.length <= 30)
  for (const cwd of ['/a', '/b', '/a']) {
    const previous = getState().tabs.serial
    dispatch({ type: 'workdir_switched', info: { ...getState().info, cwd } })
    dispatch({ type: 'files_reset' })
    assert.ok(getState().tabs.active > previous)
  }
  assert.equal(getState().tabs.items.length, 1)
  assert.deepEqual(getState().tabs.back, [])
})

test('closing the last reader hides the sidebar and reopening starts with a fresh tab', async () => {
  const { actions, tabs, watched, dispatch, getState } = fixture()
  await actions.selectFile('first.txt')
  await actions.selectFile('second.txt')
  await tabs.closeTab(getState().tabs.active)
  assert.equal(getState().drawer, 'browse')
  assert.equal(getState().files.selected, 'first.txt')
  const last = getState().tabs.active
  await tabs.closeTab(last)
  assert.equal(getState().drawer, null)
  assert.equal(watched.at(-1), null)
  dispatch({ type: 'toggle_drawer' })
  assert.equal(getState().drawer, 'browse')
  assert.notEqual(getState().tabs.active, last)
  assert.equal(getState().files.selected, null)
  assert.deepEqual(getState().files.history, [])
  await tabs.closeTab(getState().tabs.active)
  assert.equal(getState().drawer, null)
})

test('recognition is restricted to whole references and leaves network schemes alone', () => {
  assert.equal(localReference('/workspace/研究 报告.md'), '/workspace/研究 报告.md')
  for (const path of ['报告.md', './README.md', '材料/项目 一.md', '.\\材料\\项目 一.md', 'D:\\报告.md'])
    assert.equal(localReference(path), path)
  assert.deepEqual(referenceParts('材料/项目%20一.md#%E8%8A%82', true), { file: '材料/项目 一.md', anchor: '节' })
  assert.deepEqual(referenceParts('a#1%20.md', false), { file: 'a#1%20.md', anchor: '' })
  assert.equal(localReference('a.md#x', true), 'a.md#x')
  for (const path of ['file:///tmp/x.txt', 'https://site/a.md', 'javascript:open.js', '//host/path.md'])
    assert.equal(localReference(path, true), null)
})

test('reply checks batch visible paths, share duplicates and never open or watch a file', async () => {
  const { actions, api, dispatch, getState, watched } = fixture()
  dispatch({ type: 'workdir_switched', info: { ...getState().info, cwd: '/root' } })
  const batches: string[][] = []
  Object.assign(api, { checkFiles: async (inputs: string[], cwd: string) => {
    assert.equal(cwd, '/root')
    batches.push(inputs)
    return inputs.map(path => path !== 'missing.md')
  } })
  const paths = Array.from({ length: MAX_REPLY_FILE_CHECKS }, (_, i) => i + '.md')
  const results = await Promise.all([...paths, paths[0], 'missing.md'].map(path => actions.checkReplyFile(path, '/root')))
  assert.deepEqual(batches, [paths, ['missing.md']])
  assert.deepEqual(results, [...paths.map(() => '/root'), '/root', null])
  assert.equal(getState().drawer, null)
  assert.deepEqual(watched, [])
  // The target may be gone by the time the link is clicked.
  api.resolveFile = async () => { throw new Error('deleted') }
  await actions.openReplyFile(paths[0], '', '/root')
  assert.ok(getState().files.error)
  assert.deepEqual(watched, [])
})

test('only fully qualified reply paths can be checked outside the original workspace', async () => {
  const { actions, api, dispatch, getState } = fixture()
  const checked: string[] = []
  Object.assign(api, { checkFiles: async (inputs: string[]) => {
    checked.push(...inputs)
    return inputs.map(() => true)
  } })
  const windows = 'D:\\Reports', posix = '/Reports'
  dispatch({ type: 'workdir_switched', info: { ...getState().info, cwd: windows } })
  for (const origin of ['C:\\Reports', null]) {
    for (const file of ['/Reports/qty.md', '\\Reports\\qty.md', 'D:qty.md', '\\\\host\\share\\qty.md'])
      assert.equal(await actions.checkReplyFile(file, origin), null)
  }
  assert.equal(await actions.checkReplyFile('D:/Reports/qty.md', 'C:\\Reports'), windows)
  assert.equal(await actions.checkReplyFile('D:\\Reports\\qty.md', null), windows)
  actions.resetWorkspace()
  dispatch({ type: 'workdir_switched', info: { ...getState().info, cwd: posix } })
  assert.equal(await actions.checkReplyFile('//host/share/qty.md', null), null)
  assert.equal(await actions.checkReplyFile('D:/Reports/qty.md', null), null)
  assert.equal(await actions.checkReplyFile('/Reports/qty.md', '/other'), posix)
  assert.deepEqual(checked, ['D:/Reports/qty.md', 'D:\\Reports\\qty.md', '/Reports/qty.md'])
})

test('relative reply paths need their original workspace and stale checks cannot cross a switch', async () => {
  const { actions, api, dispatch, getState } = fixture()
  const switchTo = (cwd: string) => {
    actions.resetWorkspace()
    dispatch({ type: 'workdir_switched', info: { ...getState().info, cwd } })
  }
  switchTo('/a')
  let release!: (results: boolean[]) => void
  let calls = 0
  Object.assign(api, { checkFiles: () => { calls++; return new Promise<boolean[]>(resolve => { release = resolve }) } })
  assert.equal(await actions.checkReplyFile('same.md', null), null)
  assert.equal(await actions.checkReplyFile('same.md', '/b'), null)
  assert.equal(calls, 0)
  const stale = actions.checkReplyFile('same.md', '/a')
  await Promise.resolve()
  switchTo('/b')
  await actions.openReplyFile('same.md', '', '/a')
  assert.equal(getState().drawer, null)
  switchTo('/a')
  release([true])
  assert.equal(await stale, null)
  Object.assign(api, { checkFiles: async () => { throw new Error('offline') } })
  assert.equal(await actions.checkReplyFile('same.md', '/a'), null)
})

test('expansion limits precede lexing, table construction and bitmap decode', () => {
  assert.equal(withinTableBudget('a|'.repeat(500) + '\n' + '-|'.repeat(500) + '\nx\n'.repeat(200)), false)
  assert.equal(withinTableBudget('报告正文'.repeat(6750)), true)
  assert.equal(parseTable('a,'.repeat(101), ',').more, -1)
  assert.equal(parseTable('"partial', ',').more, -1)
  assert.equal(imagePixels('data:image/png;base64,AA=='), Infinity)
  const bytes = Buffer.from('89504e470d0a1a0a0000000d494844520000100000001000', 'hex')
  assert.equal(imagePixels('data:image/png;base64,' + bytes.toString('base64')), 4096 * 4096)
})

test('refresh never falls back to a bare workspace path after a task entry expires', async () => {
  const { actions, api, getState } = fixture()
  let bare = 0
  api.resolveFile = async path => { bare++; return path }
  Object.assign(api, { resolveTaskFile: async () => { throw new Error('expired') } })
  await actions.openTaskFile({ taskId: 't', runId: 'old', segmentId: 's', path: 'report.md', title: 'T', historical: false, at: 1 }, 3)
  await actions.refreshPreview()
  assert.ok(getState().files.error)
  assert.equal(bare, 0)
})

function runningTask(dispatch: (action: Action) => void) {
  const key = { taskId: 't', segmentId: 's', runId: 'r' }
  dispatch({ type: 'task_snapshot', snapshot: { taskId: 't', runId: 'r', revision: 1, title: 'T', status: 'running',
    currentAction: null, startedAt: 1, updatedAt: 1, waitingFor: null, endedAt: null, taskSeq: 0, resultPreview: '',
    opening: { task: { id: 't', segmentId: 's', title: 'T', words: 'T' }, words: 'T' } } })
  return key
}

test('a removed task cannot repopulate its in-flight list', async () => {
  const { actions, api, dispatch, getState } = fixture()
  const key = runningTask(dispatch)
  Object.assign(api, { taskFiles: async () => ({ epoch: 1, rows: [{ ...key, path: 'report.md' }] }) })
  const pending = actions.openTaskFiles(getState().tasks.list[0])
  dispatch({ type: 'task_closed', taskId: 't' })
  await pending
  assert.ok(getState().files.error)
  assert.equal(getState().files.taskList, null)
})

test('a lone task link opens its list without navigating or reading a file', async () => {
  const { actions, api, dispatch, getState, watched } = fixture()
  const key = runningTask(dispatch)
  const rows = [{ ...key, href: 'https://reader.invalid/', title: 'T', at: 1 }]
  Object.assign(api, { taskFiles: async () => ({ epoch: 1, rows }) })
  await actions.openTaskFiles(getState().tasks.list[0], true)
  assert.deepEqual(getState().files.taskList?.rows, rows)
  assert.equal(getState().files.preview, null)
  assert.equal(watched.filter(Boolean).length, 0)
})

test('user browsing accepts intranet hosts but rejects credentials and non-web schemes', async () => {
  const { browserAddress, browserBounds } = await import('../src/shared/browser.ts')
  for (const url of ['file:///tmp/x', 'mailto:x@y', 'https://user:pw@example.org', 'javascript:void(0)'])
    assert.equal(browserAddress(url), null)
  for (const url of ['http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]:5173',
    'https://192.168.1.1', 'https://172.18.1.1', 'http://10.2.3.4', 'https://wiki.internal', 'http://nas',
    'http://server.local', 'https://reader.invalid']) assert.equal(browserAddress(url), new URL(url).href)
  const { citationAddress } = await import('../src/shared/file-quote.ts')
  assert.equal(citationAddress('http://wiki/report?token=x#detail'), 'http://wiki/report')
  assert.deepEqual(browserBounds({ x: 350.2, y: 111, width: 400, height: 800 }, 1.25, { width: 800, height: 680 }),
    { x: 438, y: 139, width: 362, height: 541 })
})

test('late web events do not resurrect a closed page or overwrite another page', async () => {
  const { getState, api, tabs, web, choose } = fixture()
  const closed: number[] = []
  Object.assign(api, { browserCommand: async (id: number, cmd: { action: string }) => {
    if (cmd.action === 'close') closed.push(id)
    return true
  } })
  await web.open('file:///tmp/x')
  assert.equal(getState().files.browser?.error, 'blocked')
  tabs.closeTab(getState().tabs.active)
  await web.open('http://localhost:3000/first')
  const first = getState().files.browser!
  const tab = getState().tabs.active
  web.receive({ ...first, loading: false, title: 'Local reader' })
  await web.open('https://reader.invalid/next?secret=1')
  const second = getState().files.browser!
  web.receive({ ...second, loading: false })
  assert.deepEqual(getState().files.recent, [{ href: first.href, title: 'Local reader' }])
  await web.open('https://third.invalid/')
  assert.equal(getState().files.browser?.id, second.id)
  choose(first.id)
  await web.open('https://third.invalid/')
  web.receive(first)
  assert.deepEqual(closed, [first.id])
  assert.equal(getState().files.browser?.href, 'https://third.invalid/')
  await tabs.selectTab(tab)
  assert.equal(getState().files.browser?.error, 'sleeping')
  tabs.closeTab(tab)
  web.receive(first)
  assert.equal(getState().tabs.items.length, 2)
  assert.equal(getState().files.browser?.id, second.id)
  Object.assign(api, { clearBrowserData: async () => true })
  web.askClearBrowser()
  await web.clearBrowser()
  assert.equal(getState().files.browser, null)
  assert.equal(getState().tabs.items.length, 1)
  assert.deepEqual(getState().files.recent, [])
})

test('retry after the shell declines an open creates a new browser instance', async () => {
  const { getState, api, web } = fixture()
  const ids: number[] = []
  Object.assign(api, { browserCommand: async (id: number, cmd: { action: string }) => cmd.action !== 'open' || ids.push(id) > 1 })
  await web.open('https://reader.invalid/')
  assert.equal(getState().files.browser?.error, 'failed')
  web.command({ action: 'reload' })
  assert.deepEqual(ids, [1, 2])
})

test('a late direct task file cannot replace an explicitly opened web page', async () => {
  const { actions, api, dispatch, getState } = fixture()
  const key = runningTask(dispatch)
  Object.assign(api, { taskFiles: async () => ({ epoch: 1, rows: [{ ...key, path: 'report.md' }] }) })
  const pending = actions.openTaskFiles(getState().tasks.list[0], true)
  dispatch({ type: 'browser_open', page: { id: 8, href: 'https://reader.invalid/', title: '', loading: true, zoom: 100, back: false, forward: false } })
  await pending
  assert.equal(getState().files.browser?.id, 8)
  assert.equal(getState().files.taskList, null)
})

test('site data removal needs fresh confirmation, shows failures and permits retry', async () => {
  const { dispatch, getState, api, web: actions } = fixture()
  let calls = 0
  Object.assign(api, { clearBrowserData: async () => ++calls > 1 })
  dispatch({ type: 'settings_open' })
  actions.askClearBrowser()
  dispatch({ type: 'settings_close' })
  await actions.clearBrowser()
  assert.equal(calls, 0)
  dispatch({ type: 'settings_open' })
  actions.askClearBrowser()
  await Promise.all([actions.clearBrowser(), actions.clearBrowser()])
  assert.equal(calls, 1)
  assert.equal(getState().settings.browserClear, 'failed')
  actions.askClearBrowser()
  await actions.clearBrowser()
  assert.equal(getState().settings.browserClear, 'done')
})

test('late file resolution cannot replace a newer web page on success or failure', async () => {
  for (const failed of [false, true]) {
    const { actions, api, dispatch, getState } = fixture()
    let finish!: () => void
    api.resolveFile = () => new Promise((resolve, reject) => {
      finish = () => failed ? reject(new Error('gone')) : resolve('old.md')
    })
    const pending = actions.selectFile('old.md')
    dispatch({ type: 'browser_open', page: { id: 8, href: 'https://reader.invalid/', title: '', loading: true, zoom: 100, back: false, forward: false } })
    finish()
    await pending
    assert.equal(getState().files.browser?.id, 8)
    assert.equal(getState().files.error, null)
    assert.equal(getState().tabs.items.length, 1)
  }
})

test('retry and resume keep a failed target in its original tab without recreating closed tabs', async () => {
  const { actions, api, tabs, getState } = fixture()
  api.resolveFile = async path => {
    if (path === 'missing') throw new Error('gone')
    return path
  }
  await actions.selectFile('missing')
  await actions.refreshPreview()
  assert.equal(getState().tabs.items.length, 1)
  await actions.selectFile('ok')
  await tabs.closeTab(2)
  assert.equal(getState().tabs.active, 1)
  assert.equal(getState().tabs.items.length, 1)
  assert.equal(getState().files.requested, 'missing')
  assert.ok(getState().files.error)
  api.resolveFile = async path => path
  await actions.refreshPreview()
  assert.equal(getState().files.selected, 'missing')
  assert.equal(getState().tabs.items.length, 1)
})

import { loadedFiles } from '../src/renderer/tabs-state.ts'
import { addressCandidate } from '../src/shared/browser.ts'

test('new tab matches bounded loaded paths only and parses address candidates locally', () => {
  const { dispatch, getState } = fixture()
  dispatch({ type: 'files_listed', path: '', entries: Array.from({length: 16}, (_, i) =>
    ({ name: String(i), path: 'Folder/item' + i, kind: i === 0 ? 'folder' : 'file' })) })
  assert.equal(loadedFiles(getState().files, 'folder/ITEM').length, 12)
  assert.deepEqual(loadedFiles(getState().files, 'item0'), [])
  assert.equal(addressCandidate('report.md'), 'https://report.md/')
  assert.equal(addressCandidate('localhost:8080/a'), 'http://localhost:8080/a')
  assert.equal(addressCandidate('http://10.0.0.1:8080'), 'http://10.0.0.1:8080/')
  for (const text of ['file:///tmp/x', 'http://u:p@site/', 'javascript:alert(1)', 'docs/report.md', 'a search']) {
    assert.equal(addressCandidate(text), null)
  }
})

test('switching to known folders checks hidden web tabs before invoking the host', async () => {
  const { createWorkDirActions } = await import('../src/renderer/workdir-actions.ts')
  const { dispatch, getState, api, web, tabs } = fixture()
  const view = { current: '/a', defaultDir: '/default', isDefault: false, recent: ['/b'] }
  dispatch({ type: 'workdir_loaded', view })
  const switched: string[] = []
  Object.assign(api, {
    browserCommand: async () => true,
    chooseWorkDir: async () => '/default',
    switchWorkDir: async (dir: string, options: { confirmed: boolean }) => {
      if (options.confirmed) switched.push(dir)
      return { ok: true, state: view }
    },
  })
  const dirs = createWorkDirActions({ api: api as unknown as AgentApi, dispatch, getState, errorMessage: String, showToast() {} })
  await web.open('https://reader.invalid/')
  await tabs.newTab()
  assert.equal(getState().files.browser, null)
  await dirs.switchTo('/b')
  assert.equal(getState().workDir.confirm, '/b')
  dirs.cancelConfirm()
  assert.equal(getState().workDir.confirm, null)
  await dirs.choose()
  assert.equal(getState().workDir.confirm, '/default')
  assert.deepEqual(switched, [])
  dirs.confirm()
  assert.deepEqual(switched, ['/default'])
})

test('a shortened file reopens at the first page even when the saved offset is at EOF', async () => {
  for (const size of [10, 30]) {
    const { actions, dispatch, api, getState } = fixture()
    await actions.selectFile('a')
    for (const offset of [10, 20, 30, 40]) dispatch({ type: 'files_previewed', preview: page('a', offset) })
    actions.browsePosition(320)
    api.previewFile = async (path, offset = 0) => {
      if (offset > size) throw new Error('Invalid read position')
      return { ...page(path, offset, 'two'), size }
    }
    await actions.refreshPreview()
    const files = getState().files
    assert.equal(files.preview?.offset, 0)
    assert.equal(files.updated, true)
    assert.deepEqual(files.history[0].offsets, [0])
    assert.deepEqual(files.history[0].prior, [])
    assert.equal(files.history[0].top, 0)
    await actions.refreshPreview()
    assert.equal(getState().files.updated, false)
  }
})

test('restoring extra pages preserves the change notice from the first page', async () => {
  const { actions, dispatch, api, getState, tabs } = fixture()
  await actions.selectFile('a')
  dispatch({ type: 'files_previewed', preview: page('a', 10) })
  actions.browsePosition(123)
  await tabs.newTab()
  api.previewFile = async (path, offset) => page(path, offset, 'two')
  await tabs.selectTab(1)
  assert.equal(getState().files.pages.length, 2)
  assert.equal(getState().files.updated, true)
})

test('closing a task during resolution or preview cancels its pending file and watch', async () => {
  for (const duringRead of [false, true]) {
    const { actions, api, dispatch, getState, watched } = fixture()
    const key = runningTask(dispatch)
    const close = () => dispatch({ type: 'task_closed', taskId: key.taskId })
    Object.assign(api, { resolveTaskFile: async () => {
      if (!duringRead) close()
      return 'report.md'
    } })
    api.previewFile = async path => { close(); return page(path) }
    await actions.openTaskFile({ ...key, path: 'report.md', title: 'T', historical: false, at: 1 }, 3)
    assert.ok(getState().files.error)
    assert.equal(getState().files.preview, null)
    assert.equal(getState().files.recent.length, 0)
    assert.equal(watched.includes('report.md'), duringRead)
    assert.deepEqual(watched, duringRead ? ['report.md', null] : [])
  }
})

test('hidden tree and website data removal leave the closed reader idle', async () => {
  const { actions, api, dispatch, getState, web, watched } = fixture()
  let reads = 0
  Object.assign(api, { browserCommand: async () => true, clearBrowserData: async () => true,
    listFiles: async () => { reads++; return { entries: [] } } })
  await actions.selectFile('report.txt')
  await web.open('https://reader.invalid/')
  dispatch({ type: 'tab_tree', open: true })
  dispatch({ type: 'close_drawer' })
  actions.leaveReader()
  dispatch({ type: 'files_leave' })
  actions.filesAfterTurn()
  assert.equal(reads, 0)
  dispatch({ type: 'settings_open' })
  web.askClearBrowser()
  await web.clearBrowser()
  assert.equal(getState().drawer, null)
  assert.equal(getState().settings.browserClear, 'done')
  assert.equal(getState().files.selected, 'report.txt')
  assert.deepEqual(watched.filter(Boolean), ['report.txt'])
})

test('web excerpts can only attach to their original draft and the latest request wins', async () => {
  const { api, getState, web } = fixture()
  const draft = { key: 'main', epoch: 1, version: 1, sequence: 1 }
  const applied: string[] = []
  const href = 'https://reader.invalid/'
  let calls = 0
  Object.assign(api, { browserCommand: async () => true,
    browserExcerpt: async () => ({ kind: 'web', name: 'Report', href, text: String(++calls), truncated: false }) })
  await web.open(href)
  web.receive({ ...getState().files.browser!, loading: false })
  const cite = () => web.quoteWeb(() => ({ ...draft }), quote => applied.push(quote.text))
  for (const field of ['version', 'epoch', 'sequence'] as const) {
    const pending = cite()
    draft[field]++
    await pending
  }
  await Promise.all([cite(), cite()])
  assert.deepEqual(applied, ['5'])
})

test('switching files keeps one watch and only looks up applications when opening the menu', async () => {
  const { actions, api, tabs, watched, getState } = fixture()
  api.previewFile = async path => ({ ...page(path), openable: true })
  let calls = 0
  Object.assign(api, { fileApps: async () => { calls++; return [] } })
  await actions.selectFile('a.md')
  await actions.selectFile('b.md')
  for (let i = 0; i < 30; i++) await tabs.selectTab(1 + i % 2)
  assert.equal(calls, 0)
  assert.equal(watched.filter(path => path === null).length, 31)
  assert.equal(watched.filter(Boolean).length, 32)
  assert.ok(watched.every((path, i) => i % 2 === 0 ? path !== null : path === null))
  await actions.toggleOpenMenu()
  await actions.toggleOpenMenu()
  await actions.toggleOpenMenu()
  assert.equal(calls, 1)
  await actions.refreshPreview()
  assert.equal(calls, 1)
  await actions.toggleOpenMenu()
  assert.equal(calls, 2)
  assert.equal(getState().files.menu, true)
  api.previewFile = async path => page(path)
  await actions.selectFile('run.sh')
  await actions.toggleOpenMenu()
  assert.equal(calls, 2)
})

test('in-flight application requests are shared per preview and cannot update a later preview', async () => {
  const { actions, api, getState } = fixture()
  api.previewFile = async path => ({ ...page(path), openable: true })
  const pending: ((apps: string[]) => void)[] = []
  Object.assign(api, { fileApps: () => new Promise<string[]>(resolve => pending.push(resolve)) })
  await actions.selectFile('report.md')
  const old = actions.toggleOpenMenu()
  await actions.toggleOpenMenu()
  await actions.toggleOpenMenu()
  assert.equal(pending.length, 1)
  await actions.refreshPreview()
  const current = actions.toggleOpenMenu()
  assert.equal(pending.length, 2)
  pending[0](['old'])
  await old
  assert.deepEqual(getState().files.apps, {})
  pending[1](['current'])
  await current
  assert.deepEqual(getState().files.apps['report.md'], ['current'])
})

test('a task-specific file list ignores other tasks, while the combined list follows all tasks', async () => {
  const { actions, api, dispatch, getState } = fixture()
  runningTask(dispatch)
  Object.assign(api, { taskFiles: async () => ({ epoch: 1, rows: [] }) })
  await actions.openTaskFiles(getState().tasks.list[0])
  const specific = getState()
  const combined = reduce(specific, { type: 'files_task_pending', key: null })
  const update = (taskId: string, artifactVersion?: number): Action => ({
    type: 'task_snapshot', snapshot: { taskId, artifactVersion, runId: 'r', revision: 2, title: 'T', status: 'running',
      currentAction: null, startedAt: 1, updatedAt: 2, waitingFor: null, endedAt: null, taskSeq: 0, resultPreview: '' },
  })
  for (const change of [update('other', 4), { type: 'task_closed', taskId: 'other' } as const]) {
    assert.equal(shouldRefreshTaskFiles(specific, specific, change), false)
    assert.equal(shouldRefreshTaskFiles(combined, combined, change), true)
  }
  assert.equal(shouldRefreshTaskFiles(specific, specific, update('t')), false)
  assert.equal(shouldRefreshTaskFiles(specific, specific, update('t', 2)), true)
  assert.equal(shouldRefreshTaskFiles(specific, specific, { type: 'task_closed', taskId: 't' }), true)
  assert.equal(shouldRefreshTaskFiles(specific, reduce(specific, { type: 'close_drawer' }), update('t', 3)), false)
})
