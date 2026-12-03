import { test, expect } from './fixtures.ts'
import { run, until } from './smoke-kit.ts'
import { timelinePlace } from '../../src/renderer/timeline-search.ts'
import { dailyMemory, fileDetail, REPORT_MEMORY, REPORT_TITLE } from './smoke-memory.ts'
import { installedDiagnostics } from './diagnostics-artifact.ts'
import { modelToolResults } from '../fixtures/model-tool-results.ts'

test('installed artifact completes memory and restart acceptance', async ({ scenario }) => {
  expect(process.env.VIVA_SMOKE_EXECUTABLE, 'Set VIVA_SMOKE_EXECUTABLE to the installed application').toBeTruthy()
  const check = await scenario({ phase: 'memory', bridge: 'real' })
  await check.run('memory')
  await check.run('resume')
  await test.step('installed model resolves a cross-language memory', async () => {
    const app = check.current!
    const note = await dailyMemory(app.window, REPORT_TITLE)
    const { sources } = await run(app.window, fileDetail(note.identity))
    const place = (sources as Array<{ link: string | null }>).flatMap(({ link }) => link ? timelinePlace(link) ?? [] : [])[0]
    expect(place, 'The installed app must retain an original source link').toBeTruthy()
    const reopened = await run(app.window, `window.agent.resumeTopic(${JSON.stringify(place!.segmentId)})`)
    expect(reopened.ok).toBe(true)
    const query = '查一下 Weekly report is due to Zhang San every Friday by close of business.'
    const grounded = (offset: number) => check.model!.requests.slice(offset).some(request => {
      const results = JSON.stringify(modelToolResults(request as { messages: readonly { content?: unknown }[] }, 'memory_recall'))
      return results.includes(REPORT_MEMORY) && results.includes('notes')
    })
    // Cold-starting the installed ONNX runtime after restart can exceed the query budget on the first call while the worker warms up.
    const offset = check.model!.requests.length
    await expect.poll(async () => {
      if (grounded(offset)) return true
      const ended = await run(app.window, `(window.vivaSmokeEvents ?? []).filter(event => event.type === 'turn_end').length`)
      await run(app.window, `window.agent.prompt(${JSON.stringify(query)}, [], crypto.randomUUID())`)
      await until(app.window, `(window.vivaSmokeEvents ?? []).filter(event => event.type === 'turn_end').length > ${ended}`, 'the recall turn ending')
      return grounded(offset)
    }, {
      timeout: 25_000,
      intervals: [500, 1_000, 1_500],
      message: 'The installed ONNX runtime should send the grounded memory as a semantic tool result',
    }).toBe(true)
  })
  await test.step('installed diagnostics exports metadata and clears without restarting memory', async () => {
    await installedDiagnostics(check.current!, check.info.outputPath('diagnostics'), [REPORT_MEMORY, REPORT_TITLE])
  })
})
