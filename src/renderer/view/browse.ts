import { newTabView } from './new-tab.ts'
import { webView } from './browser.ts'
import { webReference } from '../../shared/file-preview.ts'
import { referenceParts, safeHref } from './markdown.ts'
import { quoteExcerptInfo } from '../../shared/message-quote.ts'
import { localeRevision, onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { formatSize } from '../selectors.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { openControl, previewBody, tableToggle } from './files-panel.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'

const button = (label: string, onClick: () => void, glyph?: Parameters<typeof icon>[0], disabled = false) =>
  h('button', { type: 'button', class: glyph ? 'icon-btn' : 'btn btn-outline btn-small', title: label, 'aria-label': label, onClick, disabled },
    glyph ? icon(glyph, 16) : label)

export function sources(root: Element) {
  const links = new Map<string, string>()
  for (const link of root.querySelectorAll<HTMLAnchorElement>('a.md-link[href]')) {
    const href = webReference(link.href)
    if (!href) continue
    const url = new URL(href)
    links.set(url.href, (link.textContent || url.hostname).slice(0, 160))
    if (links.size === 50) break
  }
  return [...links].map(([href, title]) => ({ href, title }))
}

function search(body: HTMLElement) {
  const status = h('span', { role: 'status' })
  const field = h('input', { type: 'search', class: 'browse-search', placeholder: t('browse.find'), 'aria-label': t('browse.find') })
  let offset = 0
  function find() {
    const query = field.value
    if (!query) return
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    let visited = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? ''
      const index = text.indexOf(query, Math.max(0, offset - visited))
      if (index >= 0) {
        const range = new Range()
        range.setStart(node, index)
        range.setEnd(node, index + query.length)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        const target = body
        queueLayout(range, () => {
          if (!target.isConnected) return
          const top = range.getBoundingClientRect().top - target.getBoundingClientRect().top
          return () => { if (target.parentElement) target.parentElement.scrollTop = top }
        })
        offset = visited + index + query.length
        status.textContent = ''
        return
      }
      visited += text.length
    }
    if (offset) { offset = 0; return find() }
    status.textContent = t('browse.missing')
  }
  field.oninput = () => { offset = 0; status.textContent = '' }
  field.onkeydown = event => {
    if (!event.isComposing && event.keyCode !== 229 && event.key === 'Enter') { event.preventDefault(); find() }
  }
  const toggle = button(t('browse.find'), () => {
    bar.hidden = !bar.hidden
    toggle.setAttribute('aria-expanded', String(!bar.hidden))
    if (bar.hidden) toggle.focus()
    else { field.focus(); field.select() }
  }, 'search')
  toggle.dataset.fileFind = ''
  toggle.setAttribute('aria-expanded', 'false')
  const bar = h('div', { class: 'browse-bar file-find', hidden: true }, icon('search', 15), field, status,
    button(t('browse.next'), find, 'down'), button(t('browse.closeFind'), () => toggle.click(), 'close'))
  // Automatic paging replaces the content, but the field, its caret and the match offset stay put.
  return { bar, toggle, extend(next: HTMLElement) { body = next; status.textContent = '' } }
}

/** On an explicit refresh keep the first visible paragraph, even when earlier text grew. */
function refresh(root: HTMLElement, handlers: Handlers) {
  const pane = root.querySelector<HTMLElement>('.file-preview[data-path]')
  if (!pane) return handlers.refreshPreview()
  queueLayout(pane, () => {
    const top = pane.getBoundingClientRect().top
    const blocks = [...pane.querySelectorAll<HTMLElement>('.md-heading,.file-doc p')]
    const block = blocks.find(node => node.getBoundingClientRect().bottom > top)
    const bookmark = block && pane.scrollTop > 0 ? {
      label: block.textContent?.slice(0, 120) ?? '', offset: block.getBoundingClientRect().top - top,
    } : undefined
    return () => { if (pane.isConnected) handlers.refreshPreview(bookmark) }
  })
}

function reader(root: HTMLElement, files: State['files'], handlers: Handlers, top: number, anchor: string, previousFind?: ReturnType<typeof search>) {
  const body = previewBody(files, handlers)
  const table = files.preview.kind === 'csv' && files.view === 'table'
  const more = !table && files.preview.nextOffset != null
  const auto = more && files.pages.length < 3
  const quote = button(t('browse.quote'), () => {
    const selection = window.getSelection()
    if (!selection || !selection.rangeCount || selection.isCollapsed || !body.contains(selection.getRangeAt(0).commonAncestorContainer)) return
    const start = selection.getRangeAt(0)
    const heading = headings.filter(node => start.comparePoint(node, 0) <= 0).at(-1)?.textContent?.trim().slice(0, 120) ?? ''
    const { name, scope, documentId, version } = files.preview
    handlers.quoteFile({ kind: 'file', name, heading, scope, documentId, version, ...quoteExcerptInfo(selection.toString()) })
  }, 'quote')
  quote.onmousedown = e => e.preventDefault()
  quote.hidden = true
  const pane = h('div', { class: 'file-preview', tabindex: 0, 'data-path': files.selected },
    files.previous.length ? button(t('browse.previous'), () => handlers.loadMorePreview(true)) : null,
    files.preview.kind === 'text' && /\.md$/i.test(files.selected) ? h('small', { text: t('browse.plain') }) : null,
    body, more ? button(auto ? t('files-panel.load.more') : t('browse.more'), () => handlers.loadMorePreview()) : null)
  if (auto) pane.onscroll = () => queueLayout(pane, () => {
    if (pane.isConnected && pane.scrollHeight - pane.scrollTop - pane.clientHeight < 400) return () => handlers.loadMorePreview()
  })
  const headings = [...body.querySelectorAll<HTMLElement>('.md-heading')]
  const outline = h('select', { class: 'browse-outline', 'aria-label': t('browse.outline') },
    h('option', { text: t('browse.outline'), disabled: true, selected: true }),
    headings.map(node => h('option', { text: node.textContent })))
  outline.onchange = () => {
    const target = headings[outline.selectedIndex - 1]
    outline.selectedIndex = 0
    target?.scrollIntoView({ block: 'start' })
    pane.focus({ preventScroll: true })
  }
  const slug = (value: string) => value.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-')
  const bookmark = files.bookmark
  queueLayout(body, () => {
    const block = bookmark && [...pane.querySelectorAll<HTMLElement>('.md-heading,.file-doc p')]
      .find(node => node.textContent?.slice(0, 120) === bookmark.label)
    const restored = block ? block.getBoundingClientRect().top - pane.getBoundingClientRect().top - bookmark.offset : top
    return () => {
    if (!pane.isConnected) return
    if (anchor) {
      const match = headings.find(node => slug(node.textContent ?? '') === slug(anchor))
      if (match) match.scrollIntoView({ block: 'start' })
      else pane.prepend(h('small', { role: 'status', text: t('browse.noAnchor') }))
    } else {
      pane.scrollTop = restored
      if (bookmark && !block) pane.prepend(h('small', { role: 'status', text: t('browse.noAnchor') }))
    }
    if (document.activeElement === document.body) pane.focus({ preventScroll: true })
    }
  })
  const links = sources(body)
  quote.dataset.quoteSelection = 'true'
  const find = previousFind ?? search(body)
  previousFind?.extend(body)
  const back = button(t('browse.back'), () => handlers.browseTravel(-1), 'back')
  const forward = button(t('browse.forward'), () => handlers.browseTravel(1), 'forward')
  const tree = button(t('tabs.tree'), handlers.toggleTree, 'folder')
  const options = button(t('browse.tools'), handlers.toggleOpenMenu, 'more')
  options.dataset.fileTools = ''
  const source = button(t('browse.links') + ' · ' + links.length, () => handlers.browseSources(links), 'globe')
  source.append(h('span', { text: t('browse.sources') }), h('span', { text: String(links.length) }))
  const nav = h('div', { class: 'browse-bar', 'data-file-nav': true }, back, forward,
    headings.length ? h('label', { class: 'file-outline' }, icon('outline', 16), h('span', { text: t('browse.outline') }), outline, icon('chevron', 13)) : null,
    h('span', { class: 'file-name' }), quote, links.length ? source : null, find.toggle, tree, options)

  const canWrap = files.preview.kind === 'code' || !!body.querySelector('.md-code')
  pane.dataset.wrap = String(canWrap)
  const wrap = h('button', { type: 'button', class: 'open-item', onClick: () => {
    pane.dataset.wrap = String(pane.dataset.wrap !== 'true')
    handlers.toggleOpenMenu()
  } }, icon('wrap', 16), t('browse.wrap'))
  const refreshFile = h('button', { type: 'button', class: 'open-item', onClick: () => {
    handlers.toggleOpenMenu()
    refresh(root, handlers)
  } }, icon('refresh', 16), t('browse.refresh'))
  const tools = h('div', { class: 'file-tools', role: 'group', 'aria-label': t('browse.tools') },
    h('div', { class: 'file-info' },
      h('strong', { class: 'file-name', title: files.selected, text: files.preview.name }),
      h('small', { class: 'file-size', text: t('browse.current') + ' · ' + formatSize(files.preview.size) })),
    files.preview.kind === 'csv' ? tableToggle(files, handlers) : null,
    canWrap ? wrap : null, refreshFile)
  let actions: HTMLElement | undefined
  let apps: unknown
  return { pane, find, render(state: State, canBack: boolean, canForward: boolean) {
    const f = state.files
    back.disabled = !canBack
    forward.disabled = !canForward
    tree.setAttribute('aria-pressed', String(state.tabs.tree))
    options.setAttribute('aria-expanded', String(f.menu))
    if (f.menu) {
      wrap.setAttribute('aria-pressed', pane.dataset.wrap!)
      const choices = Object.hasOwn(f.apps, f.preview.path) ? f.apps[f.preview.path] : undefined
      if (!actions || apps !== choices) {
        apps = choices
        const next = openControl(f.preview, choices, handlers)
        if (actions) {
          const focused = actions.contains(document.activeElement)
          actions.replaceWith(next)
          if (focused) next.querySelector('button')?.focus({ preventScroll: true })
        } else tools.insertBefore(next, canWrap ? wrap : refreshFile)
        actions = next
      }
    } else {
      const picker = tools.querySelector('details')
      if (picker) picker.open = false
      if (tools.contains(document.activeElement)) options.focus({ preventScroll: true })
    }
    return [nav, ...(f.menu ? [tools] : []), find.bar]
  } }
}

const readers = new WeakMap<HTMLElement, { preview: unknown, mode: string, locale: number, view: ReturnType<typeof reader> }>()

export function browseView(root: HTMLElement, state: State, handlers: Handlers) {
  const f = state.files
  if (f.terminal) {
    readers.delete(root)
    return [handlers.terminalPanel(f.terminal)]
  }
  if (f.browser) {
    readers.delete(root)
    return webView(root, handlers, f.browser, state.tabs)
  }
  const entry = f.history[f.index]
  if (!f.selected && !f.requested && !f.links.length && !f.taskKey) {
    readers.delete(root)
    return [newTabView(root, state, handlers)]
  }
  const p = f.preview
  const canBack = !!state.tabs.back.length || (!!entry && (!f.selected || !!f.index))
  const canForward = !!state.tabs.forward.length || (!!f.selected && f.index + 1 < f.history.length)
  const notices: HTMLElement[] = []
  if (f.error) notices.push(h('p', { class: 'form-error', role: 'alert', text: f.error }))
  if (f.updated) notices.push(button(t('browse.changed'), () => refresh(root, handlers)))
  if (p) {
    let cached = readers.get(root)
    if (!cached || cached.preview !== p || cached.mode !== f.view || cached.locale !== localeRevision()) {
      const previous = cached?.view.pane
      const sameFile = previous && previous.dataset.path === f.selected
      const appended = sameFile && f.pages.length > 1 && cached?.locale === localeRevision() && cached.mode === f.view
      const view = reader(root, f, handlers, appended ? previous.scrollTop : entry.top, entry.anchor,
        appended ? cached?.view.find : undefined)
      if (sameFile) view.pane.dataset.wrap = previous.dataset.wrap
      cached = { preview: p, mode: f.view, locale: localeRevision(), view }
      readers.set(root, cached)
    }
    return [...cached.view.render(state, canBack, canForward), ...notices, cached.view.pane]
  }
  const tree = button(t('tabs.tree'), handlers.toggleTree, 'folder')
  tree.setAttribute('aria-pressed', String(state.tabs.tree))
  const nav = h('div', { class: 'browse-bar', 'data-file-nav': true },
    button(t('browse.back'), () => handlers.browseTravel(-1), 'back', !canBack),
    button(t('browse.forward'), () => handlers.browseTravel(1), 'forward', !canForward),
    h('strong', { class: 'file-name', title: f.selected ?? f.requested, text: t('browse.tab') }),
    f.selected || f.requested ? button(t('browse.refresh'), () => refresh(root, handlers), 'refresh') : null, tree)
  const nodes = [nav, ...notices]
  readers.delete(root)
  if (f.loading && !f.taskList) return [...nodes, h('p', { role: 'status', text: t('extensions.loading') })]
  if (f.links.length) return [...nodes, h('div', { class: 'file-preview' }, h('strong', { text: t('browse.sources') }),
    f.links.map(({ href, title }) => h('div', { class: 'browse-bar' },
      h('button', { class: 'file-name md-link', title: href, text: title + ' · ' + new URL(href).hostname, onClick: () => handlers.openLink(href) }),
      button(t('browse.copy'), () => handlers.copyAddress(href)))))]
  const list: import('../../shared/file-preview.ts').TaskFileList | null = f.taskList
  const pane = root.querySelector<HTMLElement>('[data-file-list]') ?? h('div', { class: 'file-preview', 'data-file-list': true })
  const focus = pane.contains(document.activeElement) ? document.activeElement as HTMLElement : null
  const existing = new Map([...pane.querySelectorAll<HTMLElement>('[data-file-row]')].map(node => [node.dataset.fileRow, node]))
  const files = list ? [
    h('strong', { text: list.historical ? t('browse.taskHistory') : t('browse.task') }),
    ...list.rows.map(row => {
      const time = new Date(row.at).toLocaleTimeString()
      const key = JSON.stringify([row.taskId, row.runId, row.segmentId, 'href' in row ? ['link', row.href] : row.path, list.epoch])
      if ('href' in row) {
        const href = safeHref(webReference(row.href))
        if (!href) return null
        const url = new URL(href)
        const node = existing.get(key) ?? h('div', { class: 'browse-bar', 'data-file-row': key },
          h('button', { type: 'button', class: 'file-name md-link', title: href, onClick: () => handlers.openLink(href) }),
          button(t('browse.copy'), () => handlers.copyAddress(href)))
        node.firstElementChild!.textContent = '↗ ' + url.host + url.pathname + ' · ' + row.title + ' · ' + time
        return node
      }
      const node = existing.get(key) ?? h('button', { type: 'button', class: 'btn btn-outline btn-small', 'data-file-row': key },
        h('span', { text: row.path }), h('small', { class: 'browse-bar' }, h('span', { class: 'file-name' }), h('time')))
      const meta = node.lastElementChild!
      meta.firstElementChild!.textContent = row.title
      meta.lastElementChild!.textContent = time
      node.title = row.path + ' · ' + row.title + ' · ' + time
      node.onclick = () => handlers.openTaskFile(row, list.epoch)
      return node
    }),
    !list.rows.length ? h('small', { text: t('browse.taskEmpty') }) : null,
    list.limited ? h('small', { text: t('browse.taskLimit') }) : null,
  ] : []
  if (f.taskKey && f.error) files.push(button(t('browse.refresh'), handlers.retryTaskFiles))
  reconcileChildren(pane, files.filter((node): node is HTMLElement => node !== null))
  if (focus && document.activeElement !== focus) (focus.isConnected ? focus : pane.querySelector('button'))?.focus({ preventScroll: true })
  return [...nodes, pane]
}

export function wireBrowse(handlers: Handlers) {
  const selectedFile = h('button', { type: 'button', class: 'btn btn-outline btn-small browse-selection', hidden: true, text: t('browse.path') })
  document.body.append(selectedFile)
  onLocaleChange(() => { selectedFile.textContent = t('browse.path') })
  document.addEventListener('selectionchange', () => {
    const selection = window.getSelection()
    const button = document.querySelector<HTMLButtonElement>('#drawer [data-quote-selection]')
    if (button) {
      const container = selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : null
      button.hidden = !container || !!selection?.isCollapsed || !document.querySelector('#drawer .file-preview[data-path]')?.contains(container)
    }
    if (!selection || selection.isCollapsed || !selection.anchorNode?.parentElement?.closest('.msg-body, .msg-user-text, .hub')) {
      selectedFile.hidden = true
      return
    }
    const value = selection.toString().trim()
    selectedFile.hidden = !/^(?:\/|[a-z]:[\\/])[^\r\n]{1,999}$/i.test(value)
    if (!selectedFile.hidden) selectedFile.dataset.browsePath = value
  })
  selectedFile.onmousedown = e => e.preventDefault()
  selectedFile.onclick = () => { selectedFile.hidden = true }
  document.addEventListener('click', event => {
    const ref = event.composedPath().find(el => el instanceof HTMLElement && el.hasAttribute('data-browse-path'))
    if (!(ref instanceof HTMLElement)) return
    const base = ref.closest<HTMLElement>('.file-preview')?.dataset.path
    const value = ref.dataset.browsePath ?? ''
    try {
      const { file, anchor } = referenceParts(value, ref.dataset.href === 'true')
      if (ref.dataset.browseRoot) return handlers.openReplyFile(file, anchor, ref.dataset.browseRoot)
      const absolute = /^(?:\/|[a-z]:[\\/])/i.test(file)
      if (!absolute && !base) handlers.inputProblem(t('browse.relative'))
      else handlers.selectFile(absolute ? file : file ? (base ?? '').replace(/[^/]+$/, '') + file : base!, anchor)
    } catch { handlers.inputProblem(t('browse.invalid')) }
  })
}
