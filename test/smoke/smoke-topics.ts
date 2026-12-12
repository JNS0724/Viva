import { capture, newTopic, run, until, type SmokeWindow } from './smoke-kit.ts'

export async function checkTopics(win: SmokeWindow, outDir: string): Promise<string[]> {
  const failures: string[] = []
  const identity = 'window.agent.getInfo().then(info => info.sessionId)'
  const previous = await run(win, identity)
  await run(win, `document.querySelector('.ctx-chip').click()`)
  await capture(win, outDir, 'context-menu')
  await run(win, `document.querySelector('[data-context="clear"]').click()`)
  await capture(win, outDir, 'context-confirm')
  await run(win, `document.querySelector('.ctx-confirm .btn-outline').click()`)
  if (await run(win, identity) !== previous) failures.push('Cancelling clear changed the session')
  await newTopic(win)
  await until(win, `(async () => (await window.agent.getInfo()).sessionId !== ${JSON.stringify(previous)}
    && document.querySelector('.ctx-chip[aria-expanded="false"]:enabled') !== null)()`, 'new context ready')
  if (await run(win, `!!document.querySelector('#earlier .topic-back')`)) failures.push('History permits switching context')
  await capture(win, outDir, 'context-clear')
  return failures
}
