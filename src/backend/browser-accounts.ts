import fs from 'node:fs'
import path from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { Secrets } from './host.ts'
import { t } from '../shared/i18n/translate.ts'

export type BrowserStorageState = Awaited<ReturnType<BrowserContext['storageState']>>
type Account = { origin: string; name: string; sealed: string }
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
const MAX_ACCOUNTS = 32

export function createBrowserAccounts(file: string, crypto: Secrets) {
  function read(): Account[] {
    let raw: string
    try { raw = fs.readFileSync(file, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const data: unknown = JSON.parse(raw)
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

  return {
    list: () => read().map(({ origin, name }) => ({ origin, name })),
    load(origin: string, name: string): BrowserStorageState {
      const entry = read().find(row => row.origin === origin && row.name === name)
      if (!entry) throw new Error(t('main.browser.account.missing', { origin, account: name }))
      try { return JSON.parse(crypto.decryptString(Buffer.from(entry.sealed, 'base64'))) as BrowserStorageState }
      catch { throw new Error(t('main.browser.account.unreadable')) }
    },
    save(origin: string, name: string, snapshot: BrowserStorageState) {
      if (!crypto.isEncryptionAvailable()) throw new Error(t('main.browser.encryption.unavailable'))
      const hostname = new URL(origin).hostname
      const accounts = read().filter(row => row.origin !== origin || row.name !== name)
      const cookies = snapshot.cookies.filter(cookie => {
        const domain = cookie.domain.slice(cookie.domain.startsWith('.') ? 1 : 0)
        return hostname === domain || (cookie.domain.startsWith('.') && hostname.endsWith(`.${domain}`))
      })
      const origins = snapshot.origins.filter(row => row.origin === origin)
      const data = JSON.stringify({ cookies, origins })
      if (accounts.length >= MAX_ACCOUNTS || Buffer.byteLength(data) > MAX_SNAPSHOT_BYTES) throw new Error(t('main.browser.store.full'))
      accounts.push({ origin, name, sealed: crypto.encryptString(data).toString('base64') })
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts }), { mode: 0o600 })
      fs.renameSync(tmp, file)
    },
  }
}
