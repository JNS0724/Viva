import { browseView } from './browse.ts'
import { blank, tabReaders } from '../tabs-state.ts'
import { t } from '../../shared/i18n/translate.ts'
import { createFileTree } from './files-panel.ts'
import { h } from './dom.ts'
import { icon } from './icons.ts'
import { queueLayout, reconcileChildren } from './reconcile.ts'

function renderTabs(view: DrawerView, state: State) {
  const { tabs, handlers } = view
  const children = tabReaders(state).map(({ id, reader }) => {
    const web = reader.browser
    const path = reader.selected || reader.requested
    const name = reader.terminal ? t('tabs.terminal') + ' ' + reader.terminal : web ? web.title || web.href : path ? path.split('/').at(-1) || path :
      reader.taskKey ? t('browse.task') : reader.links.length ? t('browse.sources') : t('tabs.new')
    const existing = tabs.querySelector<HTMLElement>('[data-reader-id="' + id + '"]')
    const tab = existing ?? h('div', { class: 'reader-tab', 'data-reader-id': id },
      h('button', { type: 'button', role: 'tab', class: 'tab', onClick: () => handlers.selectTab(id) }),
      h('button', { type: 'button', class: 'icon-btn', onClick: () => handlers.closeTab(id) }, icon('close', 14)))
    tab.dataset.blank = String(blank(reader))
    const button = tab.querySelector('button')!
    const active = state.tabs.active === id
    if (button.textContent !== name) button.replaceChildren(icon(reader.terminal ? 'terminal' : web ? 'globe' : path ? 'file' : 'layers', 15), h('span', { text: name }))
    button.title = web ? web.href : path || name
    button.setAttribute('aria-selected', String(active))
    button.tabIndex = active ? 0 : -1
    tab.lastElementChild!.setAttribute('aria-label', t('tabs.close') + ' ' + name)
    return tab
  })
  const focus = tabs.contains(document.activeElement)
  reconcileChildren(tabs, children)
  if (state.tabs.active !== view.active) {
    view.active = state.tabs.active
    const current = tabs.querySelector<HTMLButtonElement>('[aria-selected=true]')!
    if (focus) current.focus({ preventScroll: true })
    queueLayout(tabs, () => () => current.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  }
  view.add.setAttribute('aria-label', t('tabs.new'))
  const enlarged = state.files.enlarged
  const label = enlarged ? t('browse.restore') : t('browse.expand')
  view.expand.title = label
  view.expand.setAttribute('aria-label', label)
  if (view.expand.dataset.enlarged !== String(enlarged)) {
    view.expand.dataset.enlarged = String(enlarged)
    view.expand.replaceChildren(icon(enlarged ? 'collapse' : 'expand', 16))
  }
}

type DrawerView = {
  body: HTMLElement, tabs: HTMLElement, expand: HTMLButtonElement, add: HTMLButtonElement, active: number, close: HTMLButtonElement,
  request: HTMLElement, requestLabel: HTMLElement, requestButton: HTMLButtonElement,
  handlers: Handlers,
  files?: ReturnType<typeof createFileTree>, folder: HTMLElement, treeHeader: HTMLElement, filter: HTMLInputElement, closeTree: HTMLButtonElement, treeTop: number,
}
const drawers = new WeakMap<HTMLElement, DrawerView>()

function createDrawer(container: HTMLElement, handlers: Handlers): DrawerView {
  const requestLabel = h('span')
  const requestButton = h('button', { class: 'btn btn-primary btn-small', type: 'button' })
  const filter = h('input', { type: 'search', class: 'browse-search' })
  const closeTree = h('button', { type: 'button', class: 'icon-btn', onClick: () => view.handlers.toggleTree() }, icon('close', 15))
  const view: DrawerView = {
    handlers, active: 0, treeTop: 0,
    folder: h('div', { class: 'reader-tree' }),
    filter, closeTree, treeHeader: h('div', { class: 'browse-bar' }, filter, closeTree),
    expand: h('button', { type: 'button', class: 'icon-btn', onClick: () => handlers.browseExpand() }),
    add: h('button', { type: 'button', class: 'icon-btn', onClick: () => handlers.newTab() }, icon('plus', 16)),
    request: h('div', { class: 'drawer-request', hidden: true }, requestLabel, requestButton),
    requestLabel, requestButton,
    body: h('div', { class: 'drawer-body', role: 'tabpanel' }),
    tabs: h('div', { class: 'reader-tabs', role: 'tablist' }),
    close: h('button', { type: 'button', class: 'icon-btn' }, icon('panel', 16)),
  }
  view.close.addEventListener('click', () => view.handlers.closeDrawer())
  view.requestButton.addEventListener('click', () => view.handlers.jumpToRequest())
  const resize = h('div', { class: 'drawer-resize', role: 'separator', tabindex: 0, 'aria-orientation': 'vertical', 'aria-label': t('browse.size') })
  const shell = container.closest<HTMLElement>('.app') ?? container
  const size = (value?: number) => {
    if (value === undefined) shell.style.removeProperty('--drawer-width')
    else shell.style.setProperty('--drawer-width', Math.max(360, Math.min(value, innerWidth * .55, innerWidth - 692)) + 'px')
    queueLayout(resize, () => {
      const width = container.clientWidth
      return () => resize.setAttribute('aria-valuenow', String(width))
    })
  }
  resize.onpointerdown = event => { resize.setPointerCapture(event.pointerId); event.preventDefault() }
  resize.onpointermove = event => { if (resize.hasPointerCapture(event.pointerId)) size(innerWidth - event.clientX) }
  resize.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Home') size()
    else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) size(container.clientWidth + (event.key === 'ArrowLeft' ? 16 : -16))
    else return
    event.preventDefault()
  }
  view.tabs.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return
    const buttons = [...view.tabs.querySelectorAll<HTMLButtonElement>('[role=tab]')]
    const i = buttons.indexOf(event.target as HTMLButtonElement)
    if (i < 0) return
    const n = buttons.length
    const next = new Map([['ArrowLeft', (i+n-1)%n], ['ArrowRight', (i+1)%n], ['Home', 0], ['End', n-1]]).get(event.key)
    if (next !== undefined) buttons[next].click()
    else if (event.key === 'Delete') buttons[i].parentElement!.querySelector<HTMLButtonElement>('.icon-btn')!.click()
    else return
    event.preventDefault()
  }
  view.filter.oninput = () => filterRows(view)
  container.append(resize, h('div', { class: 'drawer-head' }, view.tabs, view.add, view.expand, view.close),
    view.request, h('div', { class: 'reader-split' }, view.body, view.folder))
  drawers.set(container, view)
  return view
}

/** Right-hand drawer, opened from the title bar: reading and workspace files. */
export function renderDrawer(container: HTMLElement, state: State, handlers: Handlers) {
  container.dataset.enlarged = String(state.drawer === 'browse' && state.files.enlarged)
  container.dataset.open = String(Boolean(state.drawer))
  if (!state.drawer) {
    container.dataset.tab = ''
    container.replaceChildren()
    drawers.delete(container)
    return
  }
  const view = drawers.get(container) ?? createDrawer(container, handlers)
  view.handlers = handlers
  renderTabs(view, state)
  const closeLabel = t('drawer.close.panel')
  if (view.close.getAttribute('aria-label') !== closeLabel) view.close.setAttribute('aria-label', closeLabel)
  view.request.hidden = !(state.permission || state.question || state.secret)
  const requestLabel = t('island-dom.needs.your.attention')
  const requestButton = t('drawer.open.request')
  if (view.requestLabel.textContent !== requestLabel) view.requestLabel.textContent = requestLabel
  if (view.requestButton.textContent !== requestButton) view.requestButton.textContent = requestButton
  reconcileChildren(view.body, browseView(view.body, state, handlers))
  container.dataset.tab = 'browse'
  const open = state.tabs.tree && !state.files.browser
  view.folder.hidden = !open
  if (!open) {
    if (view.files) {
      view.files = undefined
      view.folder.replaceChildren()
    }
    return
  }
  const focused = document.activeElement
  const title = focused instanceof HTMLButtonElement && view.folder.contains(focused) ? focused.title : ''
  view.filter.placeholder = t('tabs.filter')
  view.filter.setAttribute('aria-label', t('tabs.filter'))
  view.closeTree.setAttribute('aria-label', t('tabs.closeTree'))
  if (!view.files) {
    const files = view.files = createFileTree(handlers)
    files.tree.onscroll = () => {
      if (files.tree.isConnected) view.treeTop = files.tree.scrollTop
    }
    reconcileChildren(view.folder, [view.treeHeader, files.element])
    queueLayout(files.tree, () => () => {
      if (files.tree.isConnected) files.tree.scrollTop = view.treeTop
    })
  }
  const { tree } = view.files
  view.files.render(state, view.filter.value.trim().toLowerCase())
  if (title && !focused?.isConnected) queueLayout(view.folder, () => () => {
    if (tree.isConnected && document.activeElement === document.body)
      (tree.querySelector<HTMLElement>('[title="' + CSS.escape(title) + '"]') ?? view.filter).focus({ preventScroll: true })
  })
}

function filterRows(view: DrawerView) {
  const query = view.filter.value.trim().toLowerCase()
  for (const row of view.folder.querySelectorAll<HTMLButtonElement>('.file-row')) row.hidden = !row.title.toLowerCase().includes(query)
}
