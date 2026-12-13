import { browserAddress, MAX_LIVE_PAGES, type BrowserEvent, type BrowserPage, type BrowserRect } from '../shared/browser.ts'
import { t } from '../shared/i18n/translate.ts'
import { blank, MAX_TABS, saveReader, tabReaders } from './tabs-state.ts'
import type { DraftSnapshot } from '../shared/composer-draft.ts'
import type { WebQuote } from '../shared/file-quote.ts'
import type { createTabsActions } from './tabs-actions.ts'

type Command = Args<'browser:command'>[1]
type Navigation = Pick<ReturnType<typeof createTabsActions>, 'selectTab' | 'closeTab'>
type Deps = Pick<ActionDeps, 'api' | 'getState' | 'dispatch'> & Navigation & {
  escape: () => void, find: () => void, refresh: () => void, leaveReader: () => void,
  warn: (message: string) => void, choose: (pages: BrowserPage[]) => Promise<number | null>
}

export function createBrowserActions({ api, getState, dispatch, escape, find, refresh, leaveReader, selectTab, closeTab, warn, choose }: Deps) {
  let sequence = 0
  let activation = 0
  let excerpts = 0
  const live = new Set<number>()
  const ready = new Set<number>()
  let sent = ''
  const page = () => getState().files.browser
  const pages = (state: State) => tabReaders(state).flatMap(tab => tab.reader.browser ? [tab.reader.browser] : [])
  function release(id: number) {
    if (!live.delete(id)) return
    ready.delete(id)
    void api.browserCommand(id, { action: 'close' }).catch(() => {})
  }
  function sync(before: State, after: State) {
    const old = before.files.browser
    if (old?.id !== after.files.browser?.id || before.drawer !== after.drawer) {
      activation++
      sent = ''
      if (old && ready.has(old.id)) void api.browserCommand(old.id, { action: 'layout', rect: null }).catch(() => {})
    }
    if (live.size && (before.tabs !== after.tabs || old !== after.files.browser)) {
      const current = pages(after)
      for (const id of live) if (!current.some(p => p.id === id && p.error !== 'sleeping')) release(id)
    }
  }
  function fail(id: number) {
    const current = pages(getState()).find(p => p.id === id)
    if (!current || !live.has(id)) return
    release(id)
    dispatch({ type: 'browser_update', page: { ...current, loading: false, error: 'failed' } })
  }
  function command(cmd: Command) {
    const current = page()
    if (!current) return
    const id = current.id
    if (cmd.action === 'reload' && !live.has(id)) { void open(current.failedTarget ?? current.href, true); return }
    if (ready.has(id)) void api.browserCommand(id, cmd).then(ok => { if (!ok) fail(id) }, () => fail(id))
  }
  function layout(rect: BrowserRect | null) {
    const id = page()?.id
    if (!id || !ready.has(id)) return
    const key = JSON.stringify(rect)
    if (sent === key) return
    sent = key
    command({ action: 'layout', rect })
  }
  function receive(event: BrowserEvent) {
    if (!live.has(event.id)) return
    if (!('key' in event)) return dispatch({ type: 'browser_update', page: event })
    if (event.id !== page()?.id) return
    if (event.key === 'escape') escape()
    if (event.key === 'find') find()
    if (event.key === 'measure') { sent = ''; refresh() }
  }
  async function open(href: string, replace = false) {
    const state = getState()
    if (state.settings.browserClear === 'busy') return
    const url = browserAddress(href)
    const existing = !replace && url && tabReaders(state).find(tab => tab.reader.browser?.href === url)
    if (existing) {
      dispatch({ type: 'open_drawer', tab: 'browse' })
      return selectTab(existing.id)
    }
    const add = !replace && !blank(saveReader(state.files))
    if (add && state.tabs.items.length >= MAX_TABS) return warn(t('tabs.limit'))
    if (url && live.size >= MAX_LIVE_PAGES) {
      const token = activation
      layout(null)
      const picked = await choose(pages(state).filter(p => live.has(p.id)))
      refresh()
      if (picked === null || token !== activation || getState().settings.browserClear === 'busy' ||
          getState().info.cwd !== state.info.cwd || state.tabs.active !== getState().tabs.active || !live.has(picked)) return
      const victim = pages(getState()).find(p => p.id === picked)
      if (!victim) return
      release(picked)
      dispatch({ type: 'browser_update', page: { ...victim, proposed: undefined, back: false, forward: false, loading: false, error: 'sleeping' } })
    }
    leaveReader()
    if (add) dispatch({ type: 'tab_activate' })
    if (getState().tabs.tree) dispatch({ type: 'tab_tree', open: false })
    const id = ++sequence
    dispatch({ type: 'open_drawer', tab: 'browse' })
    dispatch({ type: 'browser_open', page: { id, href: url || href, title: '', loading: !!url,
      back: false, forward: false, zoom: 100, ...(!url ? { error: 'blocked' as const } : {}) } })
    if (!url) return
    live.add(id)
    try {
      const ok = await api.browserCommand(id, { action: 'open', href: url })
      if (!live.has(id)) return
      if (!ok) return fail(id)
      ready.add(id)
      if (page()?.id === id) refresh()
    } catch { fail(id) }
  }
  return { receive, layout, sync, open, command,
    async quoteWeb(draft: () => Pick<DraftSnapshot, 'key' | 'epoch' | 'version' | 'sequence'> | null, apply: (quote: WebQuote) => void) {
      const current = page(), origin = draft()
      if (!current || current.loading || current.error || !origin) return
      const request = ++excerpts, token = activation, previous = getState().quote
      const quote = await api.browserExcerpt(current.id, current.href).catch(() => null)
      const next = draft()
      if (request !== excerpts || token !== activation || previous !== getState().quote ||
          next?.key !== origin.key || next.epoch !== origin.epoch || next.version !== origin.version || next.sequence !== origin.sequence) return
      if (!quote || page()?.href !== current.href || getState().question) return warn(t('web.changed'))
      apply(quote)
    },
    askClearBrowser() { dispatch({ type: 'browser_clear', phase: 'confirm' }) },
    cancelClearBrowser() { dispatch({ type: 'browser_clear', phase: 'idle' }) },
    async clearBrowser() {
      if (getState().settings.browserClear !== 'confirm') return
      dispatch({ type: 'browser_clear', phase: 'busy' })
      const state = getState()
      const web = tabReaders(state).filter(tab => tab.reader.browser)
      for (const tab of web) if (tab.id !== state.tabs.active) closeTab(tab.id)
      if (state.files.browser) closeTab(state.tabs.active)
      dispatch({ type: 'browser_forget' })
      const ok = await api.clearBrowserData().catch(() => false)
      dispatch({ type: 'browser_clear', phase: ok ? 'done' : 'failed' })
    },
  }
}
