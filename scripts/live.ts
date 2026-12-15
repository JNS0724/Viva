// npm run live: the live check before a release (docs/live-check.md). Isolates each attempt in a fresh profile with
// the real DeepSeek model (external phases live, then live-resume; test/smoke/live.ts), then writes smoke/live/report.md.
//
//   npm run live                          all scenarios, 3 times each
//   npm run live -- --set core            the core ones (every beta)
//   npm run live -- --only steer,desk     the ones named
//   npm run live -- --repeat 1            once each
//   npm run live -- --app "/Applications/Viva.app/Contents/MacOS/Viva"   the installed app instead of this checkout
//   npm run live -- --dry                 the fake model: tries the check itself, not the model (most scenarios fail)
//
// The key comes from DEEPSEEK_API_KEY, or else from LIVE_ENV (default ~/.config/viva/live-test.env, one line
// DEEPSEEK_API_KEY=...), as for npm run live:memory; it is never printed or written to the report.
// Each run uses an owned temporary profile; the report stays in smoke/live.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { BALANCE_STOP } from '../test/smoke/live-balance.ts'
import { summarize } from './live-report.mjs'
import { runExternalScenario } from '../test/smoke/run-external.ts'
import type { PhaseReport } from '../test/smoke/live.ts'
import type { SmokePhase } from '../test/smoke/fixtures.ts'
import { repeatOf, selectScenarios } from '../test/smoke/live.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const ENV_FILE = process.env.LIVE_ENV || path.join(os.homedir(), '.config', 'viva', 'live-test.env')
const DRY_KEY = 'smoke-fake-key'

const { values: args } = parseArgs({
  options: {
    set: { type: 'string', default: 'full' },
    only: { type: 'string' },
    repeat: { type: 'string', default: '3' },
    app: { type: 'string' },
    out: { type: 'string', default: path.join(ROOT, 'smoke') },
    baseline: { type: 'string' },
    dry: { type: 'boolean', default: false },
  },
})

function fail(message: string): never {
  console.error(`[live] ${message}`)
  process.exit(2)
}

/** The key from the environment, else from ENV_FILE (kept from other users' eyes). */
function readKey() {
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim()
  if (fromEnv) return fromEnv
  if (!fs.existsSync(ENV_FILE)) fail(`没有 DEEPSEEK_API_KEY 环境变量，也没有找到 ${ENV_FILE}。`)
  // Windows has no group or other permission bits to check.
  if (process.platform !== 'win32' && (fs.statSync(ENV_FILE).mode & 0o077) !== 0) fail(`${ENV_FILE} 其他用户也能读，请先运行 chmod 600 ${ENV_FILE}`)
  const line = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).find((l) => l.startsWith('DEEPSEEK_API_KEY='))
  const key = line?.slice('DEEPSEEK_API_KEY='.length).trim()
  if (!key) fail(`${ENV_FILE} 里没有 DEEPSEEK_API_KEY=...`)
  return key
}

const readJson = <T>(file: string): T | null => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as T : null

const out = path.resolve(args.out)
const liveDir = path.join(out, 'live')
const key = args.dry ? DRY_KEY : readKey()
// The last run's results, to compare with; then a clean folder for this one.
const baseline = readJson<Parameters<typeof summarize>[1]>(args.baseline ? path.resolve(args.baseline) : path.join(liveDir, 'report.json'))
fs.mkdirSync(liveDir, { recursive: true })
for (const phase of ['live', 'live-resume']) fs.rmSync(path.join(liveDir, `report-${phase}.json`), { force: true })
if (baseline) fs.writeFileSync(path.join(out, 'live-baseline.json'), JSON.stringify(baseline, null, 2))

const only = args.only?.split(',').map((id) => id.trim()).filter(Boolean)
const started = Date.now()
process.env.LIVE_SET = args.set
process.env.LIVE_REPEAT = args.repeat
if (only) process.env.LIVE_ONLY = only.join(',')
else delete process.env.LIVE_ONLY
process.env.DEEPSEEK_API_KEY = key
const repeat = repeatOf(process.env)
const scenarios = selectScenarios(process.env)
for (const name of ['SMOKE_PHASE', 'SMOKE_TEST_ROOT', 'SMOKE_FIXTURES']) delete process.env[name]

// A new topic retains memory, tasks, files and schedules. Only a restart within
// the same attempt should share those with another launch.
const reports = new Map<SmokePhase, PhaseReport>()
const problems: string[] = []
const set = only ? 'only ' + only.join(', ') : args.set
let stoppedAt: string | undefined
run: for (const scenario of scenarios) {
  const phases: SmokePhase[] = scenario.prepare ? ['live', 'live-resume'] : ['live']
  process.env.LIVE_ONLY = scenario.id
  for (let n = 1; n <= repeat; n++) {
    process.env.LIVE_ATTEMPT = String(n)
    const outputDirectory = path.join(out, 'attempts', scenario.id, String(n))
    const reportFile = (phase: SmokePhase) => path.join(outputDirectory, 'live', `report-${phase}.json`)
    for (const phase of phases) fs.rmSync(reportFile(phase), { force: true })
    const startedAt = new Date().toISOString()
    try {
      const failures = await runExternalScenario({ phases, outputDirectory, executable: args.app, apiKey: args.dry ? undefined : key })
      problems.push(...failures)
    } catch (error) {
      problems.push(`${scenario.id} #${n} 启动失败：${error instanceof Error ? error.message : String(error)}`)
    }
    for (const phase of phases) {
      const report = readJson<PhaseReport>(reportFile(phase))
      if (!report && problems.includes(BALANCE_STOP)) {
        stoppedAt = `${scenario.id} #${n}`
        break run
      }
      const endedAt = new Date().toISOString()
      const group: PhaseReport = reports.get(phase) ?? { phase, set, repeat, startedAt, endedAt, scenarios: [] }
      const step = scenario.prepare && phase === 'live' ? 'prepare' : 'run'
      let result = group.scenarios.find(item => item.id === scenario.id)
      if (!result) {
        const { id, title, feature, core } = scenario
        result = { id, title, feature, core: Boolean(core), step, attempts: [] }
        group.scenarios.push(result)
      }
      const row = report?.scenarios[0]
      const valid = report?.phase === phase && row?.id === scenario.id && row.step === step && row.attempts.length === 1
      result.attempts.push(valid ? row.attempts[0] : { ok: false, failures: ['缺少本次验证结果'], shots: [], ms: 0 })
      group.endedAt = endedAt
      reports.set(phase, group)
      fs.writeFileSync(path.join(liveDir, `report-${phase}.json`), JSON.stringify(group, null, 2))
      if (row?.attempts[0]?.failures.includes(BALANCE_STOP)) {
        stoppedAt = `${scenario.id} #${n}`
        if (!problems.includes(BALANCE_STOP)) problems.push(BALANCE_STOP)
        break run
      }
    }
  }
}
// A restart scenario can finish before later single-launch scenarios.
const phases = [...reports.values()]
if (phases.length) phases[phases.length - 1].endedAt = new Date().toISOString()
const { markdown, json } = summarize(phases, baseline)
const interrupted = stoppedAt ? { reason: BALANCE_STOP, stoppedAt, planned: scenarios.length } : undefined
const text = [
  ...(interrupted ? [`> **未完成** ${BALANCE_STOP}（${stoppedAt}）。计划 ${scenarios.length} 项，以下只统计已启动的场景。`, ''] : []),
  markdown,
  ...(problems.length ? ['## 未通过的检查', '', ...problems.map(problem => '- ' + problem), ''] : []),
  `总用时 ${Math.round((Date.now() - started) / 60_000)} 分钟。`, '',
].join('\n')
fs.writeFileSync(path.join(liveDir, 'report.md'), text)
fs.writeFileSync(path.join(liveDir, 'report.json'), JSON.stringify({ ...json, interrupted }, null, 2))
console.log(`[live] ${interrupted ? BALANCE_STOP + '；' : ''}通过 ${json.totals.passed} / ${json.totals.scenarios}；报告：${path.join(liveDir, 'report.md')}`)
process.exit(json.totals.failed === 0 && problems.length === 0 ? 0 : 1)
