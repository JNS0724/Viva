import { addressCandidate } from '../../shared/browser.ts'
import { webReference, type TaskFileList } from '../../shared/file-preview.ts'
import { localeRevision } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { loadedFiles } from '../tabs-state.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { safeHref } from './markdown.ts'
import { reconcileChildren } from './reconcile.ts'

type Glyph = Parameters<typeof icon>[0]
const label = (text: string) => h('small', { text })
function row(glyph: Glyph, name: string, hint: string, onClick: () => void) {
  return h('button', { type: 'button', class: 'start-row', title: hint || name, onClick }, icon(glyph, 16),
    h('span', { class: 'file-name', text: name }), hint ? label(hint) : null)
}
function home(handlers: Handlers, id: number) {
  const input = h('input', { type: 'search', placeholder: t('tabs.query'), 'aria-label': t('tabs.query'), maxlength: 4000 })
  const results = h('div', { class: 'start-results' })
  const shortcut = (glyph: Glyph, name: string, onClick: () => void) =>
    h('button', { type: 'button', onClick }, icon(glyph, 18), name)
  let grouped = false
  let files: State['files']
  let tree = false
  const tasks = shortcut('layers', t('tabs.tasks'), () => {
    input.value = ''
    grouped = !grouped
    render()
  })
  const folder = shortcut('folder', t('tabs.files'), handlers.toggleTree)
  folder.setAttribute('aria-label', t('tabs.tree'))
  const shortcuts = h('div', { class: 'start-actions' },
    shortcut('globe', t('tabs.web'), () => { input.focus(); input.select() }),
    folder, tasks, shortcut('terminal', t('tabs.terminal'), handlers.openTerminal))
  const element = h('div', { class: 'reader-start' },
    h('label', { class: 'start-query' }, icon('search', 16), input), shortcuts, results)
  function render() {
    const query = input.value.trim()
    const matches = (value: string) => value.toLowerCase().includes(query.toLowerCase())
    const nodes: HTMLElement[] = []
    const open = (path: string) => row('file', path, t('tabs.path'), () => handlers.selectFile(path))
    const web = (href: string, hint: string) => row('globe', href, hint, () => handlers.openLink(href))
    shortcuts.hidden = !!query
    folder.setAttribute('aria-pressed', String(tree))
    tasks.setAttribute('aria-pressed', String(grouped))
    tasks.title = grouped ? t('tabs.recent') : t('tabs.tasks')
    if (query) {
      const url = addressCandidate(query)
      const explicit = /^https?:\/\//i.test(query)
      if (url) nodes.push(web(url, t('tabs.web')))
      if (explicit && !url) nodes.push(label(t('web.blocked')))
      if (!explicit) {
        const paths = loadedFiles(files, query)
        nodes.push(label(t('tabs.loaded')))
        if (!paths.length) nodes.push(label(t('tabs.none')))
        for (const path of paths) nodes.push(open(path))
        if (!paths.includes(query)) nodes.push(open(query))
        if (!tree) nodes.push(row('folder', t('browse.choose'), '', handlers.toggleTree))
      }
    }
    const list: TaskFileList | null = files.taskList
    const rows = list?.rows.filter(item => matches(item.title) || matches('href' in item ? item.href : item.path)) ?? []
    const groups = new Map<string, typeof rows>()
    for (const item of rows) {
      const key = grouped ? JSON.stringify([item.taskId, item.runId, item.segmentId]) : ''
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(item)
    }
    if (files.loading) nodes.push(label(t('extensions.loading')))
    if (files.error) nodes.push(h('p', { class: 'form-error', role: 'alert', text: files.error }),
      row('refresh', t('tabs.retry'), '', handlers.retryTaskFiles))
    if (grouped && !rows.length && !files.loading && !files.error) nodes.push(label(t('browse.taskEmpty')))
    for (const group of groups.values()) {
      if (!list || !group.length) continue
      if (grouped) nodes.push(label(group[0].title))
      const hint = (title: string, at: number) => (grouped ? '' : title + ' · ') + new Date(at).toLocaleTimeString()
      const paths = group.filter(item => 'path' in item)
      if (paths.length && !grouped) nodes.push(label(t('browse.taskRecent')))
      for (const item of paths) nodes.push(row('file', item.path, hint(item.title, item.at), () => handlers.openTaskFile(item, list.epoch)))
      const links = group.filter(item => 'href' in item)
      if (links.length) nodes.push(label(t('browse.sources')))
      for (const item of links) {
        const href = safeHref(webReference(item.href))
        if (href) nodes.push(web(href, hint(item.title, item.at)))
      }
    }
    if (list?.limited) nodes.push(label(t('browse.taskLimit')))
    if (!grouped) {
      const recent = files.recent.filter(item => 'path' in item ? matches(item.path) : matches(item.href) || matches(item.title ?? ''))
      if (recent.length) nodes.push(label(t('browse.recent')))
      for (const item of recent) {
        if ('path' in item) nodes.push(row('file', item.path, '', () => handlers.selectFile(item.path, '', undefined, item.source)))
        else {
          const url = new URL(item.href)
          const title = item.title?.trim() || (url.pathname === '/' ? url.host : url.pathname)
          const link = row('globe', title, title === url.host ? '' : url.host, () => handlers.openLink(item.href))
          link.title = item.href
          nodes.push(link)
        }
      }
    }
    const focused = results.contains(document.activeElement) ? document.activeElement : null
    reconcileChildren(results, nodes)
    if (focused) (nodes.find(node => node.title === focused.getAttribute('title') && node.textContent === focused.textContent) ?? input).focus({ preventScroll: true })
  }
  input.oninput = () => { grouped = false; render() }
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    const query = input.value.trim()
    if (!query || !['Enter', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const first = results.querySelector('button')
    if (event.key === 'ArrowDown' || (addressCandidate(query) && !/^https?:\/\//i.test(query))) first?.focus()
    else if (!/^https?:\/\//i.test(query) || addressCandidate(query)) first?.click()
  }
  return { element, id, locale: localeRevision(), update(state: State) {
    files = state.files
    tree = state.tabs.tree
    render()
  } }
}

const cache = new WeakMap<HTMLElement, ReturnType<typeof home>>()
export function newTabView(host: HTMLElement, state: State, handlers: Handlers) {
  let view = cache.get(host)
  if (view?.id !== state.tabs.active || view.locale !== localeRevision()) {
    view = home(handlers, state.tabs.active)
    cache.set(host, view)
  }
  view.update(state)
  return view.element
}
