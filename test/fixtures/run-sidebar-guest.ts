// Run explicitly with node test/fixtures/run-sidebar-guest.ts. Never launch Viva or use its profile.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'viva-reader-'))
try {
  const script = join(dir, 'reader.mjs')
  writeFileSync(script, stripTypeScriptTypes(readFileSync(new URL(process.argv.includes('--tabs') ? './sidebar-tabs.ts' : './sidebar-guest.ts', import.meta.url), 'utf8')))
  const electron: string = createRequire(import.meta.url)('electron')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(electron, ['--user-data-dir=' + dir, script], { env, stdio: 'inherit', timeout: 150_000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
