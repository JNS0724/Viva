import fs from 'node:fs'
import path from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { Secrets } from './host.ts'
import { sameAccountSite, siteHostOf } from '../shared/browser-tool.ts'
import { t } from '../shared/i18n/translate.ts'

export type BrowserStorageState = Awaited<ReturnType<BrowserContext['storageState']>>
type Account = { origin: string; name: string; sealed: string }
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
const MAX_STORE_BYTES = 16 * 1024 * 1024
const MAX_ACCOUNTS = 32

function scopeCookies(origin: string, cookies: BrowserStorageState['cookies']): BrowserStorageState['cookies'] {
  const base = new URL(origin)
  const baseHost = base.hostname.toLowerCase()
  const site = siteHostOf(baseHost)
  const canSubdomain = site.includes('.') && !/^\d+\.\d+\.\d+\.\d+$/.test(site) && !site.startsWith('[')
  const scoped: BrowserStorageState['cookies'] = []
  for (const cookie of cookies) {
    const domain = cookie.domain.slice(cookie.domain.startsWith('.') ? 1 : 0).toLowerCase()
    if (!domain) continue
    const exactOrChild = domain === baseHost || domain === site || (canSubdomain && domain.endsWith(`.${site}`))
    const parentWildcard = cookie.domain.startsWith('.') && baseHost.endsWith(`.${domain}`)
    if (!exactOrChild && !parentWildcard) continue
    scoped.push({
      ...cookie,
      domain: exactOrChild ? cookie.domain : (canSubdomain ? `.${site}` : site),
      secure: cookie.secure || base.protocol === 'https:',
    })
  }
  return scoped
}

function hasReusableState(cookies: BrowserStorageState['cookies'], origins: BrowserStorageState['origins']): boolean {
  if (cookies.length > 0) return true
  return origins.some(row => row.localStorage.length > 0 || ((row as { indexedDB?: unknown[] }).indexedDB?.length ?? 0) > 0)
}

export function createBrowserAccounts(file: string, crypto: Secrets) {
  function read(): Account[] {
    let raw: string
    try {
      const stat = fs.statSync(file)
      if (stat.size > MAX_STORE_BYTES) throw new Error(t('main.browser.store.full'))
      raw = fs.readFileSync(file, 'utf8')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    let data: unknown
    try { data = JSON.parse(raw) }
    catch { throw new Error(t('main.browser.store.invalid')) }
    if (!data || typeof data !== 'object' || !('version' in data) || data.version !== 1 || !('accounts' in data) || !Array.isArray(data.accounts)) {
      throw new Error(t('main.browser.store.invalid'))
    }
    return data.accounts.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || !('origin' in entry) || !('name' in entry) || !('sealed' in entry)
        || typeof entry.origin !== 'string' || typeof entry.name !== 'string' || typeof entry.sealed !== 'string') {
        throw new Error(t('main.browser.store.invalid'))
      }
      return { origin: entry.origin, name: entry.name, sealed: entry.sealed }
    })
  }

  function resolve(origin: string, name: string): { origin: string; sealed: string; state: BrowserStorageState } {
    const rows = read()
    const entry = rows.find(row => row.origin === origin && row.name === name)
      ?? rows.find(row => row.name === name && sameAccountSite(origin, row.origin))
    if (!entry) throw new Error(t('main.browser.account.missing', { origin, account: name }))
    let parsed: BrowserStorageState
    try {
      parsed = JSON.parse(crypto.decryptString(Buffer.from(entry.sealed, 'base64'))) as BrowserStorageState
    } catch {
      throw new Error(t('main.browser.account.unreadable'))
    }
    const state: BrowserStorageState = {
      cookies: scopeCookies(entry.origin, parsed.cookies ?? []),
      origins: (parsed.origins ?? []).filter(row => sameAccountSite(row.origin, entry.origin)),
    }
    return { origin: entry.origin, sealed: entry.sealed, state }
  }

  return {
    list: () => read().map(({ origin, name }) => ({ origin, name })),
    resolve,
    load: (origin: string, name: string): BrowserStorageState => resolve(origin, name).state,
    save(origin: string, name: string, snapshot: BrowserStorageState): boolean {
      if (!crypto.isEncryptionAvailable()) throw new Error(t('main.browser.encryption.unavailable'))
      const cookies = scopeCookies(origin, snapshot.cookies)
      const origins = snapshot.origins.filter(row => sameAccountSite(row.origin, origin))
      if (!hasReusableState(cookies, origins)) return false
      const accounts = read().filter(row => row.name !== name || (row.origin !== origin && !(sameAccountSite(origin, row.origin) && sameAccountSite(row.origin, origin))))
      let data = JSON.stringify({ cookies, origins })
      if (Buffer.byteLength(data) > MAX_SNAPSHOT_BYTES) {
        // Large SPAs often cache workspace data in IndexedDB right after sign-in; fall back to cookies + localStorage.
        const slimOrigins = origins.map(({ origin: rowOrigin, localStorage }) => ({ origin: rowOrigin, localStorage }))
        if (!hasReusableState(cookies, slimOrigins)) return false
        data = JSON.stringify({ cookies, origins: slimOrigins })
      }
      if (accounts.length >= MAX_ACCOUNTS || Buffer.byteLength(data) > MAX_SNAPSHOT_BYTES) throw new Error(t('main.browser.store.full'))
      accounts.push({ origin, name, sealed: crypto.encryptString(data).toString('base64') })
      const serialized = JSON.stringify({ version: 1, accounts })
      if (Buffer.byteLength(serialized) > MAX_STORE_BYTES) throw new Error(t('main.browser.store.full'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, serialized, { mode: 0o600 })
      fs.renameSync(tmp, file)
      return true
    },
  }
}
