import type { TaskFileKey, TaskFileSource } from '../shared/file-preview.ts'
import type { ActionHandlers } from './action-types.ts'
import { initialFiles } from './files-state.ts'

export const MAX_TABS = 10
type Reader = State['files']
export type SavedReader = Pick<Reader, 'browser' | 'terminal' | 'history' | 'index' | 'taskKey' | 'links' | 'source' | 'requested'> & {
  selected: string | null, version?: string
}
type Tab = { id: number, saved?: SavedReader }
export const initialTabs = Object.freeze({ items: [{ id: 1 }] as Tab[], active: 1, serial: 1, tree: false,
  back: [] as number[], forward: [] as number[] })

export function saveReader(f: State['files']): SavedReader {
  return { terminal: f.terminal, browser: f.browser, selected: f.selected, history: f.history, index: f.index, source: f.source, version: f.preview?.version ?? f.expectedVersion,
    taskKey: f.taskKey, links: f.links, requested: f.requested }
}
export function blank(f: SavedReader) {
  return !f.terminal && !f.browser && !f.selected && !f.requested && !f.links.length && !f.taskKey
}
export function tabReaders(state: State) {
  return state.tabs.items.map(tab => ({ id: tab.id, reader: tab.saved ?? saveReader(state.files) }))
}
export function hasLiveWeb(state: State) {
  return tabReaders(state).some(({ reader }) => reader.browser && !['sleeping', 'blocked'].includes(reader.browser.error ?? ''))
}
export function hasTerminal(state: State) {
  return tabReaders(state).some(({ reader }) => reader.terminal !== null)
}
const taskId = (key?: TaskFileKey | null) => key && [key.taskId, key.runId, key.segmentId]
const identity = (source?: TaskFileSource | null) => JSON.stringify([taskId(source?.key), source?.epoch])
export function fileTarget(state: State, path: string, source?: TaskFileSource) {
  return tabReaders(state).find(({reader}) => reader.selected === path && identity(reader.source) === identity(source))?.id
}

function activate(state: State, id: number, close = false, direction = 0): State {
  const { tabs, files } = state
  const destination = tabs.items.find(tab => tab.id === id)
  const saved = destination?.saved
  const items = tabs.items.filter(tab => !close || tab.id !== tabs.active).map(tab => {
    if (tab.id === id) return { id }
    return tab.id === tabs.active ? { id: tab.id, saved: saveReader(files) } : tab
  })
  if (!destination) items.push({ id })
  const push = (stack: readonly number[]) => [...stack, tabs.active].slice(-30)
  const keep = (stack: readonly number[]) => stack.filter(n => n !== tabs.active && n !== id)
  return { ...state, tabs: { ...tabs, items, active: id, serial: Math.max(tabs.serial, id), tree: false,
    back: close ? keep(tabs.back) : direction < 0 ? tabs.back.slice(0,-1) : push(tabs.back),
    forward: close ? keep(tabs.forward) : direction < 0 ? push(tabs.forward) : direction > 0 ? tabs.forward.slice(0,-1) : [] },
    files: { ...initialFiles, ...saved, expectedVersion: saved?.version, folders: files.folders,
      expanded: files.expanded, recent: files.recent, enlarged: files.enlarged, truncated: files.truncated } }
}

export const TAB_ACTIONS = {
  terminal_open: (state, { id }) => {
    if (!state.files.terminal && !blank(saveReader(state.files))) return state
    return { ...state, tabs: { ...state.tabs, tree: false },
      files: { ...state.files, terminal: id, loading: null, taskList: null, error: null } }
  },
  tab_activate: (state, { id, direction }) => {
    if (id === state.tabs.active) return state
    if (id === undefined) return state.tabs.items.length < MAX_TABS ? activate(state, state.tabs.serial + 1) : state
    return state.tabs.items.some(tab => tab.id === id) ? activate(state, id, false, direction) : state
  },
  tab_close: (state, { id }) => {
    const { tabs } = state
    const index = tabs.items.findIndex(tab => tab.id === id)
    if (index < 0) return state
    if (id === tabs.active) {
      const neighbor = tabs.items[index + 1] ?? tabs.items[index - 1]
      if (neighbor) return activate(state, neighbor.id, true)
      const empty = activate(state, tabs.serial + 1, true)
      return state.drawer === 'browse' ? { ...empty, drawer: null } : empty
    }
    return { ...state, tabs: { ...tabs, items: tabs.items.filter(tab => tab.id !== id),
      back: tabs.back.filter(n => n !== id), forward: tabs.forward.filter(n => n !== id) } }
  },
  tab_tree: (state, { open }) => ({ ...state, tabs: { ...state.tabs, tree: open } }),
} satisfies ActionHandlers

/** Only return paths already listed in memory. An explicit open still goes through resolveFile. */
export function loadedFiles(files: State['files'], query: string) {
  const match = query.toLowerCase()
  const hits = new Set<string>()
  for (const entries of Object.values(files.folders) as { path: string, kind: string }[][]) {
    for (const entry of entries) {
      if (entry.kind === 'file' && entry.path.toLowerCase().includes(match)) hits.add(entry.path)
      if (hits.size === 12) return [...hits]
    }
  }
  return [...hits]
}
