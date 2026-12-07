// Short local feedback for one responsibility. Daily CI runs the complete source collection.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { testLevels, type TestLevel } from './test-levels.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const CONTRACTS = /^(?:ipc-contract|window-api|module-boundaries)\.test\.(?:js|ts)$/
const FEATURES = {
  conversation: /^(?:renderer-initialization\.|conversation-|composer-draft\.|message-quote\.|foreground-history\.|new-topic-|topic-|history(?:[.-])|resume-|rewind-|work-?dir(?:[.-])|workdir-|waits-|handoff-|text-submit-|assistant-stream|host-stream|report-records|state\.|secret-state\.|agent-events\.|topics\.)/,
  runtime: /^(?:diagnostics[.-]|session-timing|browser-runtime|dsh-|host-stream|malformed-tool-json|fresh-sessions|stream-runtime|stop-in-time|tool-call-budget|prewarm-runtime|mcp-bridge|mcp-manager|images-bridge|config-channel|questions(?:[.-])|(?:permission|questions|fork|stream|steer|worktree)-plugin|worktree-guard|tasks-bridge|backend-wire|backend-keeper|question-desk|mcp-import|codex-mcp|fake-dsh|trace-(?:model-calls|v3)|(?:config|policy|trace)-plugin)/,
  tasks: /^(?:tasks?(?:[.-])|session-model-badges\.|work-list\.|worktree-|schedule(?:s|[.-])|unattended-|report-records|steer-reports|waits-|handoff-|event-core|effects|side-effects|agent-events|proposal-state|proposal-draft|source-report-registration)/,
  architecture: /^(?:module-boundaries|backend-boundary|backend-wire(?:-timing)?|main-modules|ipc-contract|window-api|smoke-isolation|smoke-diagnostics|smoke-fixtures|smoke-layout|ci-check|test-feature)\.test\.(?:js|ts)$/,
  models: /^(?:models?[.-])/,
  skills: /^(?:skills?[.-])/,
  capabilities: /^(?:capabilit|extensions[.-]|plugins?[.-]|app-plugins[.-]|import-flow[.-]|config-actions[.-]|commands[.-])/,
  files: /^(?:file(?:s[.-]|-access)|workspace-files[.-]|attachments[.-]|image-(?:ipc|store)[.-]|paste[.-]|csv[.-]|remove-tree[.-])/,
  memory: /^(?:remote-)?memory[.-]/,
  rendering: /^(?:column-resize|earlier-(?:row|state)|frame|full-screen|hub-state|island-(?:desk-card|dom|view)|done-notice|long-answer|markdown|prompt-card|reader-control|reconcile|renderer-(?:css|hotpaths)|review-(?:actions|state)|scroll-follow|selectors|settings-view|stars|theme|timeline-search|turn-rail|ui-polish|user-error)\.test\.(?:js|ts)$/,
  storage: /^(?:app-db|envelope|journal|preferences|settings|history-db|task-store)\.test\.(?:js|ts)$/,
  i18n: /^i18n[.-]/,
  shell: /^(?:desk-(?:island|place)|island-main|theme|tray|window-options)\.test\.(?:js|ts)$/,
  tooling: /^(?:asar-integrity|build-page-libraries|pnpm-launcher|live(?:-approval)?|maid|observe-server|smoke-(?:diagnostics|kit|timeline-time|layout|fixtures)|ci-check|test-feature)\.test\.(?:js|ts)$/,
} as const
export type Feature = keyof typeof FEATURES
export const featureNames = Object.keys(FEATURES) as Feature[]
export const levelNames = Object.keys(testLevels) as TestLevel[]

const stem = (file: string) => path.basename(file).replace(/\.test\.(?:js|ts)$/, '')

/** Explicit cost ownership: a new file must be classified before any focused run. */
export function auditTests(files: readonly string[]): void {
  const problems = files.flatMap(file => {
    const features = featureNames.filter(name => FEATURES[name].test(path.basename(file)))
    const levels = levelNames.filter(name => testLevels[name].some(name => name === stem(file)))
    return [
      ...(!features.length ? [`${file}: missing feature`] : []),
      ...(levels.length !== 1 ? [`${file}: expected one level, found ${levels.length}`] : []),
    ]
  })
  if (problems.length) throw new Error(`Test ownership audit failed:\n${problems.join('\n')}`)
}

function filterLevels(files: readonly string[], levels?: readonly string[]): readonly string[] {
  if (levels === undefined) return files
  if (!levels.length) throw new Error('Choose at least one level.')
  for (const level of levels) if (!Object.hasOwn(testLevels, level)) throw new Error(`Unknown level: ${level}`)
  return files.filter(file => levels.some(level => testLevels[level as TestLevel].some(name => name === stem(file))))
}

function withContracts(files: readonly string[], selected: readonly string[]): string[] {
  return [...new Set([...selected, ...files.filter(file => CONTRACTS.test(path.basename(file)))])].sort()
}

export function selectAllTests(files: readonly string[], levels?: readonly string[]): string[] {
  const selected = filterLevels(files, levels)
  if (!selected.length) throw new Error('No tests found for the requested levels.')
  return withContracts(files, selected)
}

/** The same JS/TS suffixes as npm test; never recurse through a symlink or into installed dependencies. */
export function discoverTests(root: string): string[] {
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(file)
    return entry.isFile() && /\.test\.(?:js|ts)$/.test(entry.name) ? [path.relative(root, file)] : []
  })
  return walk(path.join(root, 'test')).sort()
}

/** Validate every requested group before selecting; a typo/empty group must never produce a green no-op. */
export function selectTests(files: readonly string[], names: readonly string[], levels?: readonly string[]): string[] {
  if (!names.length) throw new Error('Choose at least one feature.')
  const candidates = filterLevels(files, levels)
  const chosen = names.map(name => {
    if (!Object.hasOwn(FEATURES, name)) throw new Error(`Unknown feature: ${name}`)
    const pattern = FEATURES[name as Feature]
    const matches = candidates.filter(file => pattern.test(path.basename(file)))
    if (!matches.length) throw new Error(`No tests found for feature: ${name}`)
    return matches
  })
  return withContracts(files, chosen.flat())
}

export function runFeatures(args: readonly string[]): number {
  let files: string[]
  let label: string
  let list: boolean
  try {
    const { values, positionals: names } = parseArgs({
      args: [...args], allowPositionals: true,
      options: { list: { type: 'boolean' }, all: { type: 'boolean' }, level: { type: 'string', multiple: true } },
    })
    if (values.all && names.length) throw new Error('Choose features or --all, not both.')
    const discovered = discoverTests(ROOT)
    auditTests(discovered)
    files = values.all ? selectAllTests(discovered, values.level) : selectTests(discovered, names, values.level)
    label = `${values.all ? 'all' : [...new Set(names)].join(', ')} (${values.level?.join(', ') ?? 'all levels'})`
    list = values.list ?? false
  } catch (error) {
    console.error(`[test:feature] ${error instanceof Error ? error.message : String(error)}`)
    console.error(`Usage: npm run test:feature -- ${featureNames.join('|')} [more features] [--level ${levelNames.join('|')}] [--list]`)
    console.error('       npm run test:fast -- [--list]')
    return 2
  }
  if (list) {
    console.log(files.join('\n'))
    return 0
  }
  console.log(`[test:feature] ${label}: ${files.length} files; full verification is still required.`)
  const electron: string = createRequire(import.meta.url)('electron')
  const started = performance.now()
  const fastSet = new Set<string>(testLevels.fast)
  const throttled = (file: string) => !fastSet.has(stem(file)) && /^(?:diagnostics|memory)[.-]/.test(path.basename(file))
  const batches: Array<{ args: string[], files: string[] }> = process.platform === 'win32' && files.length > 1
    ? [
        { args: ['--test'], files: files.filter(file => !throttled(file)) },
        // Multi-process diagnostics and memory suites spawn dsh + owner + embedder workers; cap concurrency on 4-vCPU Windows VMs.
        { args: ['--test', '--test-concurrency=2'], files: files.filter(throttled) },
      ].filter(batch => batch.files.length > 0)
    : [{ args: ['--test'], files }]
  let status = 0
  for (const batch of batches) {
    // An argument array, not a shell/glob command: spaces and Windows paths remain literal arguments.
    const result = spawnSync(electron, [...batch.args, ...batch.files], {
      cwd: ROOT, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit',
    })
    if (result.error) console.error(`[test:feature] ${result.error.message}`)
    if ((result.status ?? 1) !== 0 && status === 0) status = result.status ?? 1
  }
  console.log(`[test:feature] ${(performance.now() - started).toFixed(0)} ms`)
  return status
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runFeatures(process.argv.slice(2))
}
