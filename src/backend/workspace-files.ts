import { createHash } from 'node:crypto'
import { t } from '../shared/i18n/translate.ts'
import { getLocale } from '../shared/i18n/locale.ts'
import fs from 'node:fs'
import path from 'node:path'
import hljs from 'highlight.js/lib/common'

/**
 * The 文件 tab: the workspace's folders and a preview of one file, read-only. Every path is relative to
 * the workspace and must stay inside it, links included (they are followed, then checked). Nothing here
 * writes, and programs are never opened, only shown in their folder.
 */
/** One page of a text preview; the page asks for the next when it is scrolled to the end. */
export const PREVIEW_LIMIT = 200 * 1024
const IMAGE_LIMIT = 5 * 1024 * 1024
const MAX_ENTRIES = 500
const MAX_PATH_CHARS = 1000
/** Shown, but not opened by themselves: they hold thousands of files nobody reads. */
const HEAVY = new Set(['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__'])
const MARKDOWN = new Set(['.md', '.markdown'])
const TABLES = new Set(['.csv', '.tsv'])
/** Extension → highlight.js language (its "common" set). */
const LANGUAGES: Readonly<Record<string, string>> = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript', '.ts': 'typescript', '.tsx': 'typescript',
  '.json': 'json', '.py': 'python', '.java': 'java', '.go': 'go', '.rs': 'rust', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp',
  '.hpp': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.ps1': 'powershell',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'ini', '.ini': 'ini', '.cfg': 'ini', '.conf': 'ini', '.xml': 'xml', '.html': 'xml',
  '.htm': 'xml', '.css': 'css', '.scss': 'scss', '.less': 'less', '.sql': 'sql', '.swift': 'swift', '.kt': 'kotlin', '.lua': 'lua',
  '.r': 'r', '.diff': 'diff', '.patch': 'diff', '.pl': 'perl', '.vb': 'vbnet', '.m': 'objectivec', '.graphql': 'graphql',
}
const IMAGES: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' }
/** Opening these would run them. */
const PROGRAMS = new Set(['.exe', '.bat', '.cmd', '.com', '.ps1', '.sh', '.command', '.app', '.js', '.vbs', '.wsf', '.lnk', '.msi', '.jar', '.scr', '.pkg', '.dmg'])
const BINARY_SAMPLE = 8000

export type { FilePreview, FolderEntry } from '../shared/file-preview.ts'
import type { FilePreview, FolderEntry } from '../shared/file-preview.ts'

export const fileScope = (value: string) => createHash('sha256').update(value).digest('hex')

const outside = () => new Error(t("main.workspace-files.this.location.is.outside.the.workspace"))

/**
 * @param root the workspace folder
 * @param rel a path inside it, '' for the workspace itself
 * @returns the real absolute path
 */
export function resolveInside(root: string, rel: unknown): string {
  if (typeof rel !== 'string' || path.isAbsolute(rel)) throw outside()
  if (path.normalize(rel).split(path.sep)[0] === '..' || rel.includes(':') ||
      (process.platform === 'win32' && rel.split(/[\\/]/).some(part => /^(?:con|nul|aux|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) throw outside()
  const base = fs.realpathSync(root)
  const target = path.resolve(base, rel)
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target
  const within = path.relative(base, real)
  if (within.startsWith('..') || path.isAbsolute(within)) throw outside()
  return real
}

const toRel = (root: string, abs: string) => path.relative(fs.realpathSync(root), abs).split(path.sep).join('/')
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, getLocale(), { sensitivity: 'base', numeric: true })

export function checkPath(value: unknown) {
  if (typeof value !== 'string' || value.length > MAX_PATH_CHARS) throw new Error('invalid path')
  return value
}

export function resolveWorkspaceFile(current: string, value: string) {
  const input = checkPath(value)
  // Reject foreign volumes, UNC, device paths and lexical escapes before any file access.
  if (!input || /[\x00-\x1f]/.test(input) || /^[\\/]{2}/.test(input)
    || (path.win32.isAbsolute(input) && !path.isAbsolute(input))
    || (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input))) throw outside()
  const rel = path.relative(current, path.resolve(current, input))
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..' || rel.includes(':')) throw outside()
  const real = resolveInside(current, rel)
  if (!fs.statSync(real).isFile()) throw new Error(t('main.workspace-files.this.is.not.a.file'))
  return toRel(current, real)
}

export function listFolder(root: string, rel: string): { path: string, entries: FolderEntry[], truncated: boolean } {
  const dir = resolveInside(root, rel)
  const dirents = fs.readdirSync(dir, { withFileTypes: true })
  const entries = dirents.slice(0, MAX_ENTRIES).flatMap((dirent): FolderEntry[] => {
    const abs = path.join(dir, dirent.name)
    let stat: fs.Stats
    try {
      stat = fs.statSync(abs)
    } catch {
      return []
    }
    const kind = stat.isDirectory() ? 'folder' : 'file'
    return [{ name: dirent.name, path: toRel(root, abs), kind, size: kind === 'file' ? stat.size : 0, heavy: kind === 'folder' && HEAVY.has(dirent.name) }]
  })
  const folders = entries.filter((entry) => entry.kind === 'folder').sort(byName)
  const files = entries.filter((entry) => entry.kind === 'file').sort(byName)
  return { path: toRel(root, dir), entries: [...folders, ...files], truncated: dirents.length > MAX_ENTRIES }
}

/** Whether the default app may open it. */
export const canOpen = (name: string): boolean => !PROGRAMS.has(path.extname(name).toLowerCase())

const looksBinary = (buffer: Buffer) => buffer.subarray(0, BINARY_SAMPLE).includes(0)

/** Where a page may end without splitting a character: after its last line break, else at a character edge. */
function pageEnd(buffer: Buffer): number {
  const lineEnd = buffer.lastIndexOf(0x0a)
  if (lineEnd >= 0) return lineEnd + 1
  let lead = buffer.length - 1
  while (lead > 0 && (buffer[lead] & 0xc0) === 0x80) lead -= 1
  const width = buffer[lead] >= 0xf0 ? 4 : buffer[lead] >= 0xe0 ? 3 : buffer[lead] >= 0xc0 ? 2 : 1
  return lead + width > buffer.length ? lead : buffer.length
}

/** One page from `offset`; nextOffset is null at the end. */
function readPage(file: string, size: number, offset: number): { buffer: Buffer, nextOffset: number | null } {
  const length = Math.max(0, Math.min(size - offset, PREVIEW_LIMIT))
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, buffer, 0, length, offset)
  } finally {
    fs.closeSync(fd)
  }
  if (offset + length >= size) return { buffer, nextOffset: null }
  const end = pageEnd(buffer)
  return { buffer: buffer.subarray(0, end), nextOffset: offset + end }
}

/** Code as highlight.js marks it up: its own text escaped, wrapped only in hljs spans. */
const highlighted = (text: string, language: string) => hljs.highlight(text, { language, ignoreIllegals: true }).value

/** @param page where to read from, for the pages after the first */
export function previewFile(root: string, rel: string, { offset = 0 }: { offset?: number } = {}): FilePreview {
  const file = resolveInside(root, rel)
  const stat = fs.statSync(file)
  if (!stat.isFile()) throw new Error(t("main.workspace-files.this.is.not.a.file"))
  if (!Number.isInteger(offset) || offset < 0 || offset > stat.size) throw new Error(t("main.workspace-files.invalid.read.position"))
  const name = path.basename(file)
  const ext = path.extname(name).toLowerCase()
  const base = { path: toRel(root, file), name, version: fileScope([stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join('|')), size: stat.size, openable: canOpen(name) }
  if (IMAGES[ext]) {
    if (stat.size > IMAGE_LIMIT) return { ...base, kind: 'binary' }
    return { ...base, kind: 'image', dataUrl: `data:${IMAGES[ext]};base64,${fs.readFileSync(file).toString('base64')}` }
  }
  const { buffer, nextOffset } = readPage(file, stat.size, offset)
  if (offset === 0 && looksBinary(buffer)) return { ...base, kind: 'binary' }
  const text = buffer.toString('utf8')
  const page = { offset, nextOffset }
  if (MARKDOWN.has(ext) && !offset && nextOffset === null) return { ...base, kind: 'markdown', text, ...page }
  if (TABLES.has(ext)) return { ...base, kind: 'csv', text, ...page }
  const language = LANGUAGES[ext] ?? (name.toLowerCase() === 'dockerfile' ? 'dockerfile' : null)
  if (buffer.length <= 64 * 1024 && language && hljs.getLanguage(language)) {
    const html = highlighted(text, language)
    if (html.length <= 2 * 1024 * 1024 && html.split('<span', 4501).length <= 4500)
      return { ...base, kind: 'code', language, text, html, ...page }
  }
  return { ...base, kind: 'text', text, ...page }
}
