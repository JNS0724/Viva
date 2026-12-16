import { MAX_REPLY_FILE_CHECKS, type TaskFileKey, type TaskFileRow, type TaskFileSource } from '../shared/file-preview.ts'
import { blank, fileTarget, MAX_TABS, saveReader } from './tabs-state.ts'
import { imagePixels, MAX_IMAGE_PIXELS } from './image-budget.ts'
import { t } from '../shared/i18n/translate.ts'

/** One document at a time. The backend checks the originating workspace on every operation. */
export function createFilesActions({ api, getState, dispatch, errorMessage, warn }: Pick<ActionDeps, 'api' | 'getState' | 'dispatch' | 'errorMessage'> & { warn?: (text: string) => void }) {
  let follow: ReturnType<typeof setTimeout> | undefined
  let lastAuto = 0
  let lists = 0
  let generation = 0
  let workspace = 0
  let watching = false
  let loadingApps = false
  let images = new Map<string, Promise<string>>()
  let pixels = 0
  let encoded = 0
  let active = 0
  const queue: (() => void)[] = []
  const cwd = () => getState().info.cwd
  const fail = (err: unknown) => dispatch({ type: 'files_failed', message: errorMessage(err) })
  const valid = (id: number, root: string) => generation === id && root === cwd()
  // Visible reply references share in-flight checks only. Opening a file always resolves it again.
  const checks = new Map<string, Array<(root: string | null) => void>>()
  async function checkVisibleFiles(root: string, id: number) {
    while (id === workspace && checks.size) {
      const inputs = [...checks.keys()].slice(0, MAX_REPLY_FILE_CHECKS)
      const results = await api.checkFiles(inputs, root).catch(() => [])
      if (id !== workspace) return
      inputs.forEach((input, i) => {
        for (const resolve of checks.get(input)!) resolve(results[i] && root === cwd() ? root : null)
        checks.delete(input)
      })
    }
  }
  function checkReplyFile(input: string, origin: string | null): Promise<string | null> {
    const root = cwd(), id = workspace
    if (!root) return Promise.resolve(null)
    // On Windows a leading slash still depends on the workspace drive.
    const absolute = root.startsWith('/') ? /^\/(?![\\/])/.test(input) : /^[a-z]:[\\/]/i.test(input)
    if (origin !== root && !absolute) return Promise.resolve(null)
    if (!checks.size) queueMicrotask(() => { void checkVisibleFiles(root, id) })
    return new Promise(resolve => {
      const pending = checks.get(input)
      if (pending) pending.push(resolve)
      else checks.set(input, [resolve])
    })
  }
  const live = (target: TaskFileKey) => getState().tasks.list.some(item => item.id === target.taskId &&
    item.runId === target.runId && item.segmentId === target.segmentId)
  function stop() {
    clearTimeout(follow)
    lists++
    generation++
    images = new Map()
    pixels = 0
    encoded = 0
    loadingApps = false
    if (watching) {
      watching = false
      void api.watchFile(null).catch(() => {})
    }
  }
  async function list(path: string) {
    const root = cwd(), id = workspace
    try {
      const folder = await api.listFiles(path, root)
      if (workspace === id && root === cwd()) dispatch({ type: 'files_listed', path, entries: folder.entries, truncated: folder.truncated })
    } catch (err) {
      if (workspace === id && root === cwd()) fail(err)
    }
  }
  function loadFiles() {
    const { files } = getState()
    for (const path of ['', ...files.expanded]) if (!Object.hasOwn(files.folders, path)) void list(path)
  }

  async function preview(path: string, offset = 0, replace = false, remaining: number[] = []) {
    const root = cwd(), id = generation
    try {
      const restoring = !!offset && !getState().files.preview
      const source = getState().files.source
      const current = () => {
        if (!valid(id, root)) return false
        if (!source || live(source.key)) return true
        stop()
        fail(new Error(t('browse.invalid')))
        return false
      }
      // A saved page group can be beyond EOF after a rewrite. Retry only the initial restore.
      let page = await api.previewFile(path, offset, root).catch(err => {
        if (!restoring) throw err
        return null
      })
      if (!current()) return
      if (!page || (restoring && offset >= page.size)) {
        page = await api.previewFile(path, 0, root)
        remaining = []
      }
      if (page.kind === 'image' && imagePixels(page.dataUrl ?? '') > MAX_IMAGE_PIXELS)
        page = { ...page, kind: 'binary', dataUrl: undefined }
      const extra = []
      for (const start of remaining) {
        if (!current()) return
        if ((extra.at(-1) ?? page).nextOffset !== start) break
        const part = await api.previewFile(path, start, root)
        extra.push({ ...part, path })
        if (part.version !== page.version) break
      }
      if (current()) dispatch({ type: 'files_previewed', preview: { ...page, path }, extra, replace })
    } catch (err) {
      if (valid(id, root)) fail(err)
    }
  }

  function target(path?: string, source?: TaskFileSource) {
    const state = getState()
    const existing = path ? fileTarget(state, path, source) : undefined
    if (existing === state.tabs.active || (existing === undefined && blank(saveReader(state.files)) && !state.files.browser)) return true
    if (existing === undefined && state.tabs.items.length >= MAX_TABS) {
      warn?.(t('tabs.limit'))
      return false
    }
    dispatch({ type: 'tab_activate', id: existing })
    return true
  }
  let resolving = 0
  async function selectFile(input: string, anchor = '', travel?: number, source?: TaskFileSource, bookmark?: { label: string, offset: number }, retry = false) {
    const root = cwd(), pending = generation, request = ++resolving
    const guest = getState().files.browser?.id
    if (travel === undefined && !retry) dispatch({ type: 'open_drawer', tab: 'browse' })
    let path: string | undefined
    try {
      path = source ? await api.resolveTaskFile(root, source.key, input, source.epoch) : await api.resolveFile(input, root)
    } catch { /* Report a failed target in its own tab. */ }
    if (!valid(pending, root) || request !== resolving || guest !== getState().files.browser?.id) return
    if (source && !live(source.key)) path = undefined
    if (!retry && travel === undefined && !target(path, source)) return
    if (travel === undefined && !retry && getState().tabs.tree) dispatch({ type: 'tab_tree', open: false })
    stop()
    const id = generation
    dispatch({ type: 'files_resolving', input, source })
    try {
      if (!path) throw new Error(t('browse.invalid'))
      const f = getState().files
      if (!anchor && f.history[f.index]?.path === path && travel === undefined) travel = f.index
      const saved = travel === undefined ? null : f.history[travel]
      if (travel !== undefined && saved?.path !== path) throw new Error(t('browse.invalid'))
      dispatch({ type: 'files_selected', path, anchor, travel, bookmark, source })
      watching = true
      void api.watchFile(path, root).catch(() => {
        if (valid(id, root)) dispatch({ type: 'files_updated' })
      })
      await preview(path, saved?.offsets[0], false, saved?.offsets.slice(1))
    } catch (err) {
      if (valid(id, root)) fail(new Error(t('browse.invalid')))
    }
  }

  const taskKey = (row: TaskFileKey) => ({ taskId: row.taskId, runId: row.runId, segmentId: row.segmentId })
  function startList(key: TaskFileKey | null) {
    if (!target()) return false
    stop()
    dispatch({ type: 'files_sources', links: [] })
    dispatch({ type: 'files_task_pending', key })
    return true
  }
  async function listTaskFiles(key: TaskFileKey | null, direct = false) {
    const seq = direct ? ++resolving : ++lists, id = generation, root = cwd()
    const guest = getState().files.browser?.id
    const current = () => valid(id, root) && seq === (direct ? resolving : lists) &&
      getState().drawer === 'browse' && getState().files.browser?.id === guest
    if (!direct) dispatch({ type: 'files_task_pending', key })
    try {
      if (key && !live(key)) throw new Error(t('browse.invalid'))
      const list = await api.taskFiles(root, key)
      if (!current()) return
      if (key && !live(key)) throw new Error(t('browse.invalid'))
      if (!key) list.rows = list.rows.filter(live)
      if (key && direct && !list.historical && list.rows.length === 1 && 'path' in list.rows[0] && !list.limited)
        return selectFile(list.rows[0].path, '', undefined, { key, epoch: list.epoch })
      if (!direct || startList(key)) dispatch({ type: 'files_task_list', key, list })
    } catch (err) {
      if (current() && (!direct || startList(key))) fail(err)
    }
  }
  function travelTo(index: number) {
    const entry = getState().files.history[index]
    if (entry) return selectFile(entry.path, entry.anchor, index, entry.source)
  }
  function reload(bookmark?: { label: string, offset: number }) {
    const { files } = getState()
    if (files.selected) return selectFile(files.selected, '', files.index, files.source ?? undefined, bookmark)
    if (files.requested) return selectFile(files.requested, '', undefined, files.source ?? undefined, bookmark, true)
  }
  async function fileImage(path: string): Promise<string> {
    const known = images.get(path)
    if (known) return known
    const id = generation, root = cwd()
    if (images.size >= 24) throw new Error(t('browse.partial'))
    const read = async () => {
      if (active >= 2) await new Promise<void>(resolve => queue.push(resolve))
      active++
      try {
        if (!valid(id, root) || encoded >= 12 * 1024 * 1024) throw new Error(t('browse.partial'))
        const url = await api.fileImage(path, root)
        if (!valid(id, root) || (encoded += url.length) > 12 * 1024 * 1024) throw new Error(t('browse.partial'))
        const area = imagePixels(url)
        if (pixels + area > MAX_IMAGE_PIXELS) throw new Error(t('browse.partial'))
        pixels += area
        return url
      } finally {
        active--
        queue.shift()?.()
      }
    }
    const result = read()
    images.set(path, result)
    return result
  }
  return {
    loadFiles, selectFile, fileImage, checkReplyFile,
    openReplyFile(input: string, anchor: string, root: string) {
      if (root !== cwd()) return warn?.(t('browse.rootChanged'))
      return selectFile(input, anchor)
    },
    cancelResolution() { resolving++ },
    openTaskFiles(task: BackgroundTask, direct = false) {
      dispatch({ type: 'open_drawer', tab: 'browse' })
      if (!task.runId || !task.segmentId) {
        if (startList(null)) fail(new Error(t('browse.taskEmpty')))
        return
      }
      const key = { taskId: task.id, runId: task.runId, segmentId: task.segmentId }
      if (direct || startList(key)) return listTaskFiles(key, direct)
    },
    openTaskFile(row: TaskFileRow, epoch: number) {
      return selectFile(row.path, '', undefined, { key: taskKey(row), epoch })
    },
    retryTaskFiles() { return listTaskFiles(getState().files.taskKey) },
    refreshTaskFiles() {
      const { drawer, files } = getState()
      if (drawer === 'browse' && !files.terminal && !files.browser && !files.requested && !files.selected && (!files.loading || files.loading === 'task-files') && !files.links.length && !files.error) void listTaskFiles(files.taskKey)
    },
    leaveReader: stop,
    resetWorkspace() {
      workspace++
      for (const pending of checks.values()) for (const resolve of pending) resolve(null)
      checks.clear()
      stop()
    },
    refreshPreview: reload,
    browseSources(links: State['files']['links']) {
      if (!target()) return
      stop()
      dispatch({ type: 'files_sources', links })
      dispatch({ type: 'open_drawer', tab: 'browse' })
      if (!links.length) void listTaskFiles(null)
    },
    browsePosition(top: number) { dispatch({ type: 'files_position', top }) },
    browseExpand() { dispatch({ type: 'files_expand' }) },
    browseTravel(delta: number) {
      const { files } = getState()
      return travelTo(files.index + (files.selected ? delta : 0))
    },
    toggleFolder(path: string) {
      dispatch({ type: 'files_toggled', path })
      const { files } = getState()
      if (files.expanded.includes(path) && !Object.hasOwn(files.folders, path)) void list(path)
    },
    loadMorePreview(previous = false) {
      const { preview: shown, loadingMore, previous: starts, updated } = getState().files
      const offset = previous ? starts.at(-1) : shown?.nextOffset
      if (!shown || offset == null || loadingMore || updated) return
      dispatch({ type: 'files_more' })
      void preview(shown.path, offset, previous)
    },
    onFilesChanged({ path }: { path: string }, canFollow: () => boolean = () => false) {
      if (getState().drawer !== 'browse' || getState().files.selected !== path) return
      dispatch({ type: 'files_updated' })
      clearTimeout(follow)
      follow = setTimeout(() => {
        const { files } = getState()
        if (files.browser || files.selected !== path || !files.updated || files.loading || files.pages.length > 1 || files.previous.length ||
          files.menu || Date.now() - lastAuto < 3000 || !canFollow()) return
        lastAuto = Date.now()
        void reload()
      }, 700)
    },
    revealFile(path: string) {
      dispatch({ type: 'files_menu', open: false })
      const id = generation
      void api.revealFile(path, cwd()).catch(err => { if (id === generation) fail(err) })
    },
    openFile(path: string, app: string | null = null) {
      dispatch({ type: 'files_menu', open: false })
      const id = generation
      void api.openFile(path, app, cwd()).catch(err => { if (id === generation) fail(err) })
    },
    async toggleOpenMenu() {
      const { menu, preview, apps } = getState().files
      dispatch({ type: 'files_menu', open: !menu })
      if (menu || !preview?.openable || loadingApps || Object.hasOwn(apps, preview.path)) return
      // Only the active preview owns this request. Reopening its menu shares the same lookup.
      const id = generation, root = cwd(), path = preview.path
      loadingApps = true
      const choices = await api.fileApps(path, root).catch(() => [])
      if (!valid(id, root)) return
      loadingApps = false
      dispatch({ type: 'files_apps', path, apps: choices })
    },
    setTableView: (mode: string) => dispatch({ type: 'files_view', mode }),
    filesAfterTurn() {
      dispatch({ type: 'files_stale' })
      const { drawer, tabs } = getState()
      if (drawer === 'browse' && tabs.tree) loadFiles()
    },
  }
}
