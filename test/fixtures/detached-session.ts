import { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, type SessionEvent, type SessionHeader, type SessionId, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { Session } from '@deepseek-ai/dsh-session-store'

/** Independently writable session with no persistence handle, for ingestion and recovery fixtures. */
export function detachedSession(id: SessionId, seed?: readonly SessionEvent[], header?: SessionHeader, inherited?: SessionLogOffset) {
  const log = checkSessionLog(id, header, seed, inherited, 'snapshot')
  const data = new ArraySessionData(log, new PersistedSessionDataService(new Context()))
  return Session.fromData(data, { mode: 'create' })
}
