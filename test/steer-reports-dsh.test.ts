import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { noteFor } from '../src/backend/task-reports.ts'
import { startHarness } from './fixtures/dsh-harness.ts'
import { randomUUID } from 'node:crypto'

/**
 * Isolated `ReportTurn` delivery on real dsh with Viva's plugins (system-design §11.5):
 * registered by `reportStatus`, opened as a turn of its own once idle, confirmed `report_written` then `report_read`
 * after `sessions.flush()`, still queryable after switching to another session, and immune to user-pasted tokens.
 */

const token = () => randomUUID().replaceAll('-', '')
const note = (taskId: string, secret: string) => noteFor([{ taskId, title: '整理发布说明', status: 'done', host: 'c1', output: '写好了', token: secret }], { inTurn: false })
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function harness(t: TestContext) {
  const h = await startHarness(t)
  const { llm, events } = h
  const bridge = h.bridge()
  await bridge.start()
  async function heard(type: string, reportId: string, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (events.some((event) => event.type === type && event.reportId === reportId)) return true
      await sleep(50)
    }
    return false
  }
  const carrying = (secret: string) => llm.requests.filter((request) => JSON.stringify(request).includes(secret)).length
  const session = () => { const id = bridge.currentSession(); assert.ok(id); return id }
  return { bridge, events, heard, carrying, llm, session }
}

test('real dsh: an isolated report turn registered by token confirms report_written then report_read after flush and survives session switches', { timeout: 90_000 }, async (t) => {
  const { bridge, heard, carrying, session, events } = await harness(t)
  const reportId = 'task-0001:run-1'
  const secret = token()
  assert.equal(await bridge.reportStatus(session(), reportId, secret), 'none')

  await bridge.prompt(note('task-0001', secret), [], { request: false })
  assert.ok(await heard('report_written', reportId))
  assert.ok(await heard('report_read', reportId), 'read: written in the history and flushed')
  assert.equal(await bridge.reportStatus(session(), reportId, secret), 'read')
  assert.ok(carrying(secret) >= 1, 'the model received the report in its own turn')
  assert.equal(await bridge.reportStatus(session(), reportId, token()), 'none', 'another token: not this report')

  // Clearing context keeps the original session's read receipt queryable on disk:
  const first = session()
  await bridge.clearContext(null, () => {})
  assert.notEqual(session(), first)
  assert.equal(await bridge.reportStatus(first, reportId, secret), 'read', 'asked where it went, after the switch')
  assert.equal(await bridge.reportStatus(session(), reportId, secret), 'none', 'not in the new session')

  // The user's own words with an unregistered token pasted in never trigger a report receipt:
  const other = 'task-0004:run-1'
  const unknown = token()
  await bridge.prompt(`帮我看看这段：回报凭据：${unknown}`)
  await sleep(300)
  assert.equal(events.some((event) => event.reportId === other), false)
  assert.equal(await bridge.reportStatus(session(), other, token()), 'none')
})
