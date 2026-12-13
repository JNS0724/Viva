import type { FileApp, FolderEntry as Entry } from '../../shared/file-preview.ts'
import { localeRevision, onLocaleChange } from '../../shared/i18n/locale.ts'
import { t } from '../../shared/i18n/translate.ts'
import { MAX_ROWS, parseTable } from '../csv.ts'
import { touchedPaths } from '../files-state.ts'
import { h } from './dom.ts'
import { reconcileChildren } from './reconcile.ts'
import { icon } from './icons.ts'
import { renderMarkdown } from './markdown.ts'

let REVEAL = t("files-panel.show.file.location")

/** The 文件 tab's part of the state (files-state.ts). */
type Files = State['files']
/** The file shown below the tree (files:preview). */
type Preview = Untyped

/** The page's CSP allows no style attribute, so the indent goes in through the CSSOM. */
function indented(row: HTMLButtonElement, depth: number) {
  row.style.setProperty('--depth', String(depth))
  return row
}

function folderRow(entry: Entry, depth: number, open: boolean, handlers: Handlers) {
  return indented(h('button', {
    type: 'button', class: 'file-row', 'data-kind': 'folder', 'data-heavy': String(entry.heavy), 'aria-expanded': String(open),
    title: entry.path, onClick: () => handlers.toggleFolder(entry.path),
  }, h('span', { class: 'file-caret', 'data-open': String(open) }, icon('chevron', 12)), h('span', { class: 'file-name', text: entry.name })), depth)
}

function fileRow(entry: Entry, depth: number, selected: boolean, touched: boolean, handlers: Handlers) {
  return indented(h('button', {
    type: 'button', class: 'file-row', 'data-kind': 'file', 'aria-current': String(selected),
    title: entry.path, onClick: () => handlers.selectFile(entry.path),
  },
  h('span', { class: 'file-caret' }),
  h('span', { class: 'file-name', text: entry.name }),
  touched ? h('span', { class: 'file-touched', title: t("files-panel.used.in.this.conversation"), 'aria-label': t("files-panel.used.in.this.conversation") }) : null), depth)
}

/** A picture a Markdown file names, when it is a file inside the workspace; anything else stays a link. */
function localImage(preview: Preview, handlers: Handlers) {
  const base: string[] = preview.path.split('/').slice(0, -1)
  return (src: string, alt: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('/')) return null
    const parts = [...base]
    let decoded: string
    try {
      decoded = decodeURI(src.split(/[?#]/)[0])
    } catch {
      // A malformed image address must not stop the rest of the document from rendering.
      return null
    }
    for (const part of decoded.split('/')) {
      if (part === '..') {
        if (!parts.length) return null
        parts.pop()
      } else if (part && part !== '.') parts.push(part)
    }
    const img = h('img', { class: 'file-doc-image', alt: alt || src })
    handlers.fileImage(parts.join('/')).then((url: string) => { img.src = url }, () => img.replaceWith(t("files-panel.image", { value1: alt || src })))
    return img
  }
}

/** The code as highlight.js marked it up in the main process (workspace-files.js): its text escaped, only hljs spans. */
function codeBlock(preview: Preview) {
  const code = h('code', { class: `hljs language-${preview.language}` })
  code.innerHTML = preview.html
  return h('pre', { class: 'file-text file-code' }, code)
}

function tableView(preview: Preview) {
  const { rows, more } = parseTable(preview.text, preview.name.toLowerCase().endsWith('.tsv') ? '\t' : ',')
  return h('div', { class: 'file-table-wrap' },
    h('table', { class: 'file-table' }, h('tbody', null, rows.map((row, i) => h('tr', null,
      h('th', { class: 'file-row-number', text: String(i + 1) }),
      row.map((value) => h('td', { text: value })))))),
    more < 0 || preview.nextOffset != null ? h('p', { class: 'help', text: t('browse.partial') }) : more ? h('p', { class: 'help', text: t("files-panel.showing.the.first.rows.switch.to.text", { MAX_ROWS: MAX_ROWS, more: more }) }) : null)
}

export function tableToggle(files: Files, handlers: Handlers) {
  return h('div', { class: 'file-views', role: 'group', 'aria-label': t("files-panel.view.as") },
    [['table', t("files-panel.table")], ['text', t("files-panel.text")]].map(([mode, name]) => h('button', {
      type: 'button', class: 'file-view-btn', 'aria-pressed': String(files.view === mode), text: name, onClick: () => handlers.setTableView(mode),
    })))
}

export function previewBody(files: Files, handlers: Handlers) {
  const { preview } = files
  if (preview.kind === 'markdown') return h('div', { class: 'file-doc' }, renderMarkdown(preview.text, { openLink: handlers.openLink, ...handlers, image: localImage(preview, handlers) }))
  if (preview.kind === 'code') return codeBlock(preview)
  if (preview.kind === 'csv' && files.view === 'table') return tableView(preview)
  if (preview.kind === 'text' || preview.kind === 'csv') return h('pre', { class: 'file-text', text: preview.text })
  if (preview.kind === 'image') return h('img', { class: 'file-image', src: preview.dataUrl, alt: preview.name })
  return h('p', { class: 'empty', text: t("files-panel.this.file.cannot.be.previewed.here.open") })
}

// Keep the app picker inside the file popover. Executables only offer reveal.
export function openControl(preview: Preview, apps: readonly FileApp[] | undefined, handlers: Handlers) {
  const reveal = h('button', { type: 'button', class: 'open-item open-reveal', onClick: () => handlers.revealFile(preview.path) },
    icon('folder', 16), REVEAL)
  if (!preview.openable) return h('div', { class: 'file-actions' }, reveal)
  const preferred = apps?.find(app => app.default)
  const open = h('button', {
    type: 'button', class: 'open-item open-main',
    title: preferred ? t('files-panel.open.with', { name: preferred.name }) : t('files-panel.open.with.default.app'),
    onClick: () => handlers.openFile(preview.path, preferred?.id ?? null),
  }, preferred?.icon ? h('img', { class: 'app-icon', src: preferred.icon, alt: '' }) : icon('external', 16), t('files-panel.open'))
  const choose = apps?.length ? h('details', null,
    h('summary', { class: 'open-item open-more' }, icon('layers', 16), t('files-panel.choose.an.app'), icon('chevron', 14)),
    apps.map(app => h('button', { type: 'button', class: 'open-item', onClick: () => handlers.openFile(preview.path, app.id) },
      app.icon ? h('img', { class: 'app-icon', src: app.icon, alt: '' }) : icon('file', 16),
      h('span', { class: 'open-name', text: app.name }),
      app.default ? h('span', { class: 'open-default', text: t('files-panel.default') }) : null)))
    : apps ? null : h('span', { class: 'open-item open-pending', text: t('files-panel.finding.apps.that.can.open.this.file') })
  return h('div', { class: 'file-actions' }, open, choose, reveal)
}

type TreeRow = { node: HTMLButtonElement, active: boolean, touched: boolean }

/** Keep only the visible tree. Listing another folder must not recreate its siblings. */
export function createFileTree(handlers: Handlers) {
  const tree = h('nav', { class: 'file-tree' })
  const element = h('div', { class: 'files' })
  let previous = new Map<Entry, TreeRow>()
  let inputs: unknown[] = []
  function render(state: State, query: string) {
    const { folders, expanded, selected, truncated, error } = state.files
    const next = [localeRevision(), state.info.cwd, folders, expanded, selected, truncated, error]
    if (next.every((value, i) => value === inputs[i])) return
    if (inputs[0] !== next[0]) previous.clear()
    inputs = next
    const touched = touchedPaths(state)
    const open = new Set(expanded)
    const visible = new Map<Entry, TreeRow>()
    const nodes: HTMLElement[] = []
    function visit(path: string, depth: number) {
      for (const entry of (folders[path] ?? []) as Entry[]) {
        const folder = entry.kind === 'folder'
        const active = folder ? open.has(entry.path) : entry.path === selected
        const used = !folder && touched.has(entry.path)
        let row = previous.get(entry)
        if (!row || row.active !== active || row.touched !== used) {
          const node = folder ? folderRow(entry, depth, active, handlers) : fileRow(entry, depth, active, used, handlers)
          if (query) node.hidden = !entry.path.toLowerCase().includes(query)
          row = { node, active, touched: used }
        }
        visible.set(entry, row)
        nodes.push(row.node)
        if (folder && active) visit(entry.path, depth + 1)
      }
    }
    visit('', 0)
    previous = visible
    if (!nodes.length) nodes.push(h('p', { class: 'empty', text: folders[''] === undefined
      ? t('extensions.loading') : t('files-panel.no.files.in.this.workspace.yet') }))
    tree.setAttribute('aria-label', t('files-panel.workspace.files'))
    reconcileChildren(tree, nodes)
    const notices: HTMLElement[] = []
    if (Object.values(truncated).some(Boolean)) notices.push(h('small', { text: t('browse.partial') }))
    if (error) notices.push(h('p', { class: 'form-error', role: 'alert', text: error }))
    reconcileChildren(element, [...notices, tree])
  }
  return { element, tree, render }
}

onLocaleChange(() => {
  REVEAL = t("files-panel.show.file.location")
})
