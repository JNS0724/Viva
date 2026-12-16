import { browserAddress, type BrowserPage } from '../shared/browser.ts'
import type { TaskFileKey, TaskFileList, TaskFileSource } from '../shared/file-preview.ts'
import type { FilePreview } from '../shared/file-preview.ts'
import type { ActionHandlers } from './action-types.ts'
import { fileItems } from './selectors.ts'

/**
 * The 文件 tab: the workspace's folders as they were read (by workspace path, '' for the top), which are
 * open, and the file shown below them. Folders are read again after a turn, since the agent may have
 * written; what is open and selected stays.
 */
export const initialFiles = Object.freeze({
  terminal: null as number | null,
  browser: null as import('../shared/browser.ts').BrowserPage | null,
  bookmark: null as { label: string, offset: number } | null,
  taskKey: null as TaskFileKey | null,
  taskList: null as TaskFileList | null,
  history: [] as { source?: TaskFileSource, path: string, anchor: string, top: number, offsets: number[], prior: number[], mode: string }[],
  index: -1,
  enlarged: false,
  updated: false,
  pages: [] as FilePreview[],
  previous: [] as number[],
  links: [] as { href: string, title: string }[],
  recent: [] as ({ path: string, source?: TaskFileSource } | { href: string, title?: string })[],
  folders: {},
  truncated: {} as Record<string, boolean>,
  expectedVersion: undefined as string | undefined,
  expanded: [],
  source: null as TaskFileSource | null,
  requested: '',
  selected: null,
  preview: null,
  /** The path whose preview is on its way. */
  loading: null,
  /** The next page of the preview is on its way. */
  loadingMore: false,
  /** The apps that open each file (files:apps), by workspace path. */
  apps: {},
  /** The 打开 menu is open. */
  menu: false,
  /** A CSV or TSV file as a table, or as its text. */
  view: 'table',
  error: null,
})

const HISTORY_LIMIT = 30
const PAGE_LIMIT = 3

function received(state: State, page: FilePreview, replace = false): State {
  const files = state.files
  if (page.path !== files.selected) return state
  const append = !replace && !!page.offset && files.preview
  if (append && files.preview.nextOffset !== page.offset) return state
  if (append && files.preview.version !== page.version) return withFiles(state, { loadingMore: false, updated: true })
  const roll = append && files.pages.length >= PAGE_LIMIT
  const pages = append && !roll ? [...files.pages, page] : [page]
  const previous = !page.offset ? [] : roll ? [...files.previous, files.pages[0].offset ?? 0].slice(-30)
    : replace ? files.previous.slice(0, -1) : files.previous
  const html = pages.map(p => p.html).join('')
  const preview = pages.length === 1 ? page : { ...pages[0], text: pages.map(p => p.text).join(''), nextOffset: page.nextOffset,
    ...(pages.every(p => p.kind === 'code') && html.length <= 2 * 1024 * 1024 ? { html } : { kind: pages[0].kind === 'code' ? 'text' : pages[0].kind, html: undefined }) }
  const reset = !!files.loading && !page.offset && !!files.history[files.index]?.offsets[0]
  const history = reset ? files.history.map((entry, i) => i === files.index
    ? { ...entry, offsets: [0], prior: [], top: 0, anchor: '' } : entry) : files.history
  const updated = reset || files.updated || (!!files.expectedVersion && files.expectedVersion !== page.version)
  return withFiles(state, { history, bookmark: files.loading && !reset ? files.bookmark : null, preview, pages, previous,
    loading: null, error: null, loadingMore: false, expectedVersion: undefined, updated,
    recent: [{ path: page.path, source: files.source ?? undefined }, ...files.recent.filter(item => !('path' in item) || item.path !== page.path)].slice(0, 12) })
}

const withFiles = (state: State, changes: Partial<State['files']>): State => ({ ...state, files: { ...state.files, ...changes } })

function updatePage(state: State, page: BrowserPage): State {
  const active = state.files.browser
  if (active?.id !== page.id) {
    const index = state.tabs.items.findIndex(item => item.saved?.browser?.id === page.id)
    if (index < 0 || state.tabs.items[index].saved?.browser?.error === 'sleeping') return state
    const items = state.tabs.items.map((item, i) => i === index ? { id: item.id, saved: { ...item.saved!, browser: page } } : item)
    return { ...state, tabs: { ...state.tabs, items } }
  }
  if (active.error === 'sleeping') return state
  const href = !page.loading && !page.error && !/[?#]/.test(page.href) && browserAddress(page.href)
  const recent = href && (active.loading || page.href !== active.href)
    ? [{ href, ...(page.title && { title: page.title }) }, ...state.files.recent.filter(item => !('href' in item) || item.href !== href)].slice(0, 12)
    : state.files.recent
  return withFiles(state, { browser: page, recent })
}

export function shouldRefreshTaskFiles(before: State, next: State, action: Action): boolean {
  const { files, drawer } = next
  if (drawer !== 'browse' || (!files.taskList && files.loading !== 'task-files')) return false
  if (action.type === 'tasks_restored') return true
  const owner = files.taskKey?.taskId
  if (action.type === 'task_closed') return !owner || owner === action.taskId
  if (action.type !== 'task_snapshot') return false
  const { taskId, opening, artifactVersion, endedAt } = action.snapshot
  if (owner && owner !== taskId) return false
  return !!opening || endedAt != null || artifactVersion !== before.tasks.list.find(task => task.id === taskId)?.artifactVersion
}

export const FILES_ACTIONS = {
  browser_open: (state, { page }) => withFiles(state, { browser: page, taskList: null, loading: null, error: null, menu: false }),
  browser_update: (state, { page }) => updatePage(state, page),
  browser_forget: state => withFiles(state, { recent: state.files.recent.filter(item => 'path' in item) }),
  files_listed: (state, { path, entries, truncated }) => withFiles(state, { truncated: { ...state.files.truncated, [path]: !!truncated }, folders: { ...state.files.folders, [path]: entries }, error: null }),
  files_toggled: (state, { path }) => withFiles(state, {
    expanded: state.files.expanded.includes(path) ? state.files.expanded.filter((item) => item !== path) : [...state.files.expanded, path],
  }),
  files_task_pending: (state, { key }) => withFiles(state, { taskKey: key, loading: 'task-files', error: null }),
  files_task_list: (state, { key, list }) => withFiles(state, { taskKey: key, taskList: list, loading: null, error: null }),
  files_resolving: (state, { input, source }) => withFiles(state, { browser: null, source: source ?? null, taskKey: null, taskList: null, requested: input, loading: input, error: null, menu: false,
    selected: null, preview: null, pages: [], updated: false, links: [], apps: {} }),
  files_leave: state => withFiles(state, { taskList: null, preview: null, pages: [], loading: null, loadingMore: false, menu: false, enlarged: false, apps: {}, error: null }),
  files_reset: (state) => {
    // A cached new-tab input belongs to one workspace only.
    const id = state.tabs.serial + 1
    return { ...state, files: initialFiles, tabs: { items: [{ id }], serial: id, active: id, tree: false, back: [], forward: [] } }
  },
  files_updated: (state) => withFiles(state, { updated: true }),
  files_expand: (state) => withFiles(state, { enlarged: !state.files.enlarged }),
  files_position: (state, { top }) => withFiles(state, { bookmark: null, history: state.files.history.map((item, index) =>
    index === state.files.index ? { ...item, top, anchor: '', offsets: state.files.pages.map(p => p.offset ?? 0), prior: state.files.previous, mode: state.files.view } : item) }),
  files_sources: (state, { links }) => withFiles(state, { browser: null, taskKey: null, taskList: null, requested: '', links: links.slice(0, 50), selected: null, preview: null, pages: [], loading: null, error: null, menu: false }),
  files_selected: (state, { path, anchor = '', travel, bookmark, source }) => {
    const files = state.files
    const history = travel === undefined
      ? [...files.history.slice(0, files.index + 1), { path, anchor, source, top: 0, offsets: [0], prior: [], mode: 'table' }].slice(-HISTORY_LIMIT)
      : files.history
    const index = travel ?? history.length - 1
    if (history[index]?.path !== path) return state
    return withFiles(state, { history, index, bookmark: bookmark ?? null, selected: path, loading: path, pages: [], previous: history[index].prior, links: [],
      preview: null, updated: false, loadingMore: false, error: null, menu: false, view: history[index].mode, apps: {} })
  },
  files_previewed: (state, { preview, replace, extra }) => (extra ?? []).reduce<State>((result, page) =>
    received(result, page), received(state, preview, replace)),
  files_more: (state) => withFiles(state, { loadingMore: true }),
  files_apps: (state, { path, apps }) => withFiles(state, { apps: { ...state.files.apps, [path]: apps } }),
  files_menu: (state, { open }) => withFiles(state, { menu: open }),
  files_view: (state, { mode }) => withFiles(state, { view: mode }),
  files_failed: (state, { message }) => withFiles(state, { ...(state.files.loading === 'task-files' ? { taskList: null } : {}), error: message, loading: null, loadingMore: false }),
  files_stale: (state) => withFiles(state, { folders: {}, truncated: {} }),
} satisfies ActionHandlers

const slashes = (value: unknown) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '')

/** The files the agent touched in this conversation, as workspace paths (what the tree is keyed by). */
export function touchedPaths(state: State) {
  const root = `${slashes(state.info.cwd)}/`
  return new Set(fileItems(state)
    .map((item) => slashes(item.path))
    .filter((path) => root.length > 1 && path.startsWith(root))
    .map((path) => path.slice(root.length)))
}
