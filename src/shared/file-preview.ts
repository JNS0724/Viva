export interface FileApp { readonly id: string, readonly name: string, readonly default: boolean, readonly icon: string | null }
export interface FolderEntry { name: string, path: string, kind: 'folder' | 'file', size: number, heavy: boolean }
export const MAX_REPLY_FILE_CHECKS = 12

/** A file as the preview shows it; `offset` and `nextOffset` page through text. */
export interface FilePreview {
  path: string
  name: string
  size: number
  kind: 'markdown' | 'code' | 'csv' | 'text' | 'image' | 'binary'
  text?: string
  html?: string
  language?: string
  dataUrl?: string
  offset?: number
  nextOffset?: number | null
  scope?: string
  documentId?: string
  version: string
  openable: boolean
}

export interface TaskFileKey { taskId: string, runId: string, segmentId: string }
export interface TaskFileRow extends TaskFileKey { path: string, title: string, at: number, historical: boolean }
export interface TaskLinkRow extends TaskFileKey { href: string, title: string, at: number }
export interface TaskFileList { rows: (TaskFileRow | TaskLinkRow)[], limited: boolean, historical: boolean, epoch: number }

export interface TaskFileSource { key: TaskFileKey, epoch: number }

export const MAX_URL_CHARS = 4000

/** Only user-openable web references. Never probe a candidate or retain URL credentials. */
export function webReference(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value)
    return url.username || url.password || url.href.length > MAX_URL_CHARS ? null : url.href
  } catch { return null }
}
