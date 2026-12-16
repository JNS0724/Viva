import { blank, MAX_TABS, saveReader, tabReaders } from './tabs-state.ts'
import { t } from '../shared/i18n/translate.ts'
import type { createFilesActions } from './files-actions.ts'

export function createTabsActions({ getState, dispatch, files, warn }: Pick<ActionDeps, 'getState' | 'dispatch'> & {
  files: ReturnType<typeof createFilesActions>, warn: (message: string) => void
}) {
  function resume() {
    const f = getState().files
    if (f.browser || f.terminal) return
    if (f.selected || f.requested) return files.refreshPreview()
    files.refreshTaskFiles()
  }
  function selectTab(id?: number, direction = 0) {
    const state = getState()
    if (id === state.tabs.active || (id !== undefined && !state.tabs.items.some(tab => tab.id === id))) return
    if (id === undefined && state.tabs.items.length >= MAX_TABS) return warn(t('tabs.limit'))
    files.leaveReader()
    dispatch({ type: 'tab_activate', id, direction })
    return resume()
  }
  return {
    selectTab,
    newTab() {
      const state = getState()
      const empty = tabReaders(state).find(tab => blank(tab.reader))
      if (empty && empty.id === state.tabs.active && blank(saveReader(state.files))) dispatch({ type: 'tab_tree', open: false })
      return selectTab(empty?.id)
    },
    closeTab(id: number) {
      const active = getState().tabs.active === id
      if (active) files.leaveReader()
      dispatch({ type: 'tab_close', id })
      if (active && getState().drawer === 'browse') return resume()
    },
    toggleTree() {
      const open = !getState().tabs.tree
      dispatch({ type: 'tab_tree', open })
      if (open) files.loadFiles()
    },
  }
}
