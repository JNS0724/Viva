// User browsing accepts any HTTP(S) host, including intranet and local development URLs.
import { webReference } from './file-preview.ts'
export { webReference as browserAddress }

export const MAX_LIVE_PAGES = 2
export interface BrowserPage {
  id: number
  href: string
  title: string
  proposed?: string
  failedTarget?: string
  loading: boolean
  back: boolean
  forward: boolean
  zoom: number
  error?: 'failed' | 'blocked' | 'certificate' | 'crash' | 'stopped' | 'sleeping'
}
export type BrowserEvent = BrowserPage | { id: number, key: 'escape' | 'find' | 'measure' }
export type BrowserRect = { x: number, y: number, width: number, height: number }

export function browserBounds(rect: BrowserRect, zoom: number, area: Pick<BrowserRect, 'width' | 'height'>) {
  const x = Math.max(0, Math.ceil(rect.x * zoom))
  const y = Math.max(0, Math.ceil(rect.y * zoom))
  const width = Math.min(area.width, Math.floor((rect.x + rect.width) * zoom)) - x
  const height = Math.min(area.height, Math.floor((rect.y + rect.height) * zoom)) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/** Local parsing only. Bare hostnames with a dot may also be filenames. */
export function addressCandidate(input: string) {
  const value = input.trim()
  if (/^https?:\/\//i.test(value)) return webReference(value)
  if (!/^(?:localhost|[\p{L}\d-]+(?:\.[\p{L}\d-]+)+|\[[a-f\d:]+\]|[\w-]+(?=:\d))(?::\d+)?(?:[/?#]|$)/iu.test(value)) return null
  return webReference((/^(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/?#]|$)/i.test(value) ? 'http://' : 'https://') + value)
}
