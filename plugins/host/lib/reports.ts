import { TOKEN_MARK } from '../../../src/shared/task-report.ts'

/**
 * A background task's result, delivered into an isolated `ReportTurn` of the main conversation at most once and
 * confirmed read once written and flushed (docs/system-design.md §11.5). Also recognizes legacy `viva-report` messages
 * persisted before turn isolation so crash/upgrade recovery settles them losslessly.
 */

export const REPORT_SOURCE = 'viva-report'
export const reportMessageId = (reportId: string): string => `viva-report:${reportId}`
export { TOKEN_MARK }
const MAX_ID_CHARS = 200
const TOKEN = /^[0-9a-f]{32,128}$/

export type ReportStatus = 'read' | 'pending' | 'none'

export interface ReportMessage {
  readonly id?: unknown
  readonly source?: { readonly kind?: unknown, readonly reportId?: unknown, readonly token?: unknown } | null
  readonly content?: ReadonlyArray<{ readonly type?: unknown, readonly text?: unknown }>
}

export const isReportId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS
export const isToken = (value: unknown): value is string => typeof value === 'string' && TOKEN.test(value)

const wordsOf = (message: ReportMessage): string => (message.content ?? [])
  .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n')

function isReport(message: ReportMessage | null | undefined, reportId: string, token: string): boolean {
  if (!message) return false
  if (message.source?.kind === REPORT_SOURCE) return message.source.reportId === reportId && message.source.token === token
  return wordsOf(message).includes(`${TOKEN_MARK}${token}`)
}

export interface ReportAgent {
  readonly status: string
  readonly inbox: { readonly nextTurn: readonly ReportMessage[], readonly nextStep: readonly ReportMessage[] }
  history: () => readonly ReportMessage[]
  flush: () => Promise<boolean>
}

export interface ReportDeskDeps {
  agentOf: (sessionId: string) => ReportAgent | null
  stored?: (sessionId: string) => Promise<readonly ReportMessage[] | null>
  send: (message: { type: 'report_written' | 'report_read' | 'report_dropped', sessionId: string, reportId: string }) => void
  log?: (message: string) => void
}

export function createReportDesk({ agentOf, stored = async () => null, send, log = () => {} }: ReportDeskDeps) {
  const known = new Map<string, Map<string, string>>()
  const claimed = new Map<string, Set<string>>()
  let queue: Promise<unknown> = Promise.resolve()
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const done = queue.then(work, work)
    queue = done.catch(() => undefined)
    return done
  }

  function register(sessionId: string, reportId: string, token: string) {
    known.set(sessionId, new Map([...(known.get(sessionId) ?? []), [reportId, token]]))
  }

  function reportsIn(sessionId: string, message: ReportMessage): string[] {
    const mine = known.get(sessionId)
    if (!mine) return []
    return [...mine].filter(([reportId, token]) => isReport(message, reportId, token)).map(([reportId]) => reportId)
  }

  const inHistory = (agent: ReportAgent, reportId: string, token: string) => agent.history().some((message) => isReport(message, reportId, token))
  const inInbox = (agent: ReportAgent, reportId: string, token: string) =>
    [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some((message) => isReport(message, reportId, token))

  async function statusNow(sessionId: string, reportId: string, token: string): Promise<ReportStatus | null> {
    const agent = agentOf(sessionId)
    if (!agent) {
      const history = await stored(sessionId).catch((err) => {
        log(`could not read a stored session for a report: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      })
      return history?.some((message) => isReport(message, reportId, token)) ? 'read' : 'none'
    }
    register(sessionId, reportId, token)
    if (inHistory(agent, reportId, token)) return (await agent.flush()) ? 'read' : 'pending'
    if (inInbox(agent, reportId, token) || claimed.get(sessionId)?.has(reportId)) return 'pending'
    return 'none'
  }

  async function written(sessionId: string, message: ReportMessage) {
    const ids = reportsIn(sessionId, message)
    if (!ids.length) return
    for (const id of ids) {
      claimed.get(sessionId)?.delete(id)
      send({ type: 'report_written', sessionId, reportId: id })
    }
    const agent = agentOf(sessionId)
    let flushed = false
    try {
      flushed = agent ? await agent.flush() : false
    } catch (err) {
      log(`could not flush the session after a report: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!flushed) return
    for (const reportId of ids) {
      known.get(sessionId)?.delete(reportId)
      send({ type: 'report_read', sessionId, reportId })
    }
  }

  function taken(sessionId: string, message: ReportMessage) {
    const ids = reportsIn(sessionId, message)
    if (ids.length) claimed.set(sessionId, new Set([...(claimed.get(sessionId) ?? []), ...ids]))
  }

  function discarded(sessionId: string, message: ReportMessage) {
    for (const reportId of reportsIn(sessionId, message)) send({ type: 'report_dropped', sessionId, reportId })
  }

  function idle(sessionId: string) {
    const ids = claimed.get(sessionId)
    if (!ids) return
    claimed.delete(sessionId)
    const agent = agentOf(sessionId)
    for (const reportId of ids) {
      const token = known.get(sessionId)?.get(reportId)
      if (!agent || !token || !inHistory(agent, reportId, token)) send({ type: 'report_dropped', sessionId, reportId })
    }
  }

  return {
    status: (sessionId: string, reportId: string, token: string) => {
      if (!isReportId(reportId) || !isToken(token)) return Promise.reject(new Error('invalid report'))
      return serialized(() => statusNow(sessionId, reportId, token))
    },
    written,
    taken,
    discarded,
    idle,
  }
}
