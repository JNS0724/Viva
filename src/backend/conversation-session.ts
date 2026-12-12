import type { AgentInfo } from '../shared/agent-info.ts'
import { t } from '../shared/i18n/translate.ts'
import type { Conversation, openHistoryDb } from './history-db.ts'
import { ResumeError } from './resume-failure.ts'
import type { ConversationContext } from '../shared/conversation-context.ts'

/** The selected session's view; transport-specific fields travel through without being interpreted here. */
export interface ConversationInfo extends AgentInfo { resumed?: boolean }
export interface StartedConversation extends ConversationInfo { sessionId: string | null }
interface ConversationAgent {
  reloadSession(): Promise<StartedConversation>
  switchSession(id: string | null, cwd?: string, options?: { exactly?: boolean }): Promise<StartedConversation>
  fork(request: { cwd?: string, words?: string, occurrence?: number }): Promise<
    { ok: true, info: StartedConversation } | { ok: false, reason: string }
  >
}
type History = Pick<ReturnType<typeof openHistoryDb>, 'get' | 'create' | 'latest' | 'topicOf'> & {
  rememberMain?: (next: Conversation) => void
  latestConversation?: () => Conversation | null
  hasConversation?: (id: unknown) => boolean
}

/** Owns the selected segment, directory, carried records and session transitions, never the dsh process. */
export function createConversationSession({ history, agent, info, setInfo, isBusy, folderExists, flushHistory, changed }: {
  history: () => History
  agent: () => ConversationAgent | null
  info: () => ConversationInfo
  setInfo: (info: ConversationInfo) => void
  isBusy: () => boolean
  folderExists: (dir: string) => boolean
  flushHistory: () => boolean
  changed: () => void
}) {
  let selected: Conversation | null = null
  let directory: string | null = null, defaultDirectory: string | null = null
  let carry: { conversationId: string, text: string } | null = null
  let changing = false, uncommitted = false
  let selectionToken = {}

  const current = (): Conversation => {
    if (!selected) throw new Error('conversation session has not been opened')
    return selected
  }
  const cwd = () => directory ?? defaultDirectory
  const topicId = () => current().topicId
    ?? (current().parentId ? history().topicOf(current().parentId) : null)
    ?? current().id
  const preparing = () => new Error(t('main.main.preparing.a.new.topic.please.wait'))
  const unavailable = () => new Error(t('main.main.the.assistant.is.not.connected.yet'))
  function requireIdle() {
    if (isBusy()) throw new Error(t('main.main.wait.for.this.turn.to.finish.before.2'))
  }
  const requireCurrent = (runtime: ConversationAgent, token: object) => { if (agent() !== runtime || selectionToken !== token) throw unavailable() }
  async function transition<T>(work: () => Promise<T>): Promise<T> {
    if (changing) throw preparing()
    changing = true
    try { return await work() } finally { changing = false; changed() }
  }

  const hasStored = (id: string): boolean => {
    const store = history()
    return store.hasConversation ? store.hasConversation(id) : Boolean(store.get(id))
  }

  function open(defaultCwd: string) {
    selectionToken = {}
    defaultDirectory = defaultCwd
    const store = history()
    const saved = store.latestConversation ? store.latestConversation() : store.latest()?.conversation ?? null
    selected = saved ?? store.create({ cwd: defaultCwd })
  }
  /** Stores may replace the object while saving; the identity is still its id/sessionId. */
  function select(next: Conversation) {
    selected = next
    changed()
  }
  function commitSelection(next: Conversation) { history().rememberMain?.(next); selected = next; setInfo({ ...info(), conversationId: next.id, topicId: topicId() }); uncommitted = false; changed() }
  function reset() {
    if (agent()) throw new Error('stop the runtime before resetting the selected conversation')
    selectionToken = {}
    const next = history().create({ cwd: cwd() })
    history().rememberMain?.(next)
    selected = next
    uncommitted = false
    setInfo({ ...info(), sessionId: null, conversationId: selected.id, topicId: topicId() })
  }
  function startingIn(fallback: string) {
    const saved = current()
    directory = saved.cwd && folderExists(saved.cwd) ? saved.cwd : fallback
    return { cwd: directory, resumeSessionId: saved.sessionId }
  }
  function ready(started: StartedConversation, dir: string) {
    selectionToken = {}
    const remembersHistory = started.resumed || !hasStored(current().id)
    directory = dir
    selected = { ...current(), sessionId: started.sessionId, cwd: dir }
    uncommitted = false
    return { ...started, remembersHistory, conversationId: selected.id, topicId: topicId() }
  }

  /** Exactly resumes first, then commits the directory; a failed resume keeps the selected segment. */
  async function switchAgent(id: string | null, targetCwd?: string | null, { exactly = false } = {}): Promise<StartedConversation> {
    if (exactly && !(targetCwd && folderExists(targetCwd))) throw new ResumeError('missing-dir', t('resume.missing.directory', { cwd: targetCwd ?? t('resume.folder.unrecorded') }))
    const runtime = agent(), token = selectionToken
    if (exactly && !runtime) throw new ResumeError('unavailable', unavailable().message)
    const target = targetCwd && folderExists(targetCwd) ? targetCwd : cwd()
    if (!runtime) {
      directory = target
      uncommitted = true
      return { ...info(), sessionId: id, cwd: target ?? info().cwd, resumed: false }
    }
    const previousUncommitted = uncommitted
    uncommitted = true
    try {
      const started = await runtime.switchSession(id, target ?? undefined, { exactly })
      requireCurrent(runtime, token)
      directory = target
      setInfo({ ...started, remembersHistory: started.resumed })
      return started
    } catch (error) {
      if (agent() === runtime && selectionToken === token && error instanceof ResumeError && error.info) {
        setInfo({ ...info(), ...error.info, remembersHistory: Boolean(error.info.resumed) })
        if (error.info.sessionId && error.info.sessionId !== current().sessionId) selected = { ...current(), sessionId: error.info.sessionId }
        uncommitted = false
      } else if (agent() === runtime && selectionToken === token && error instanceof ResumeError) {
        // Exact resume failures leave the original runtime session untouched.
        uncommitted = previousUncommitted
      }
      throw error
    }
  }

  function switchDirectory(dir: string) {
    requireIdle()
    if (uncommitted) throw preparing()
    return transition(async () => {
      const previous = current(), previousTopic = topicId(), stored = hasStored(previous.id), runtime = agent(), token = selectionToken
      if (!runtime) {
        directory = dir
        selected = history().create({ cwd: dir, parentId: stored ? previous.id : null, topicId: previousTopic })
        uncommitted = false
        const view = { ...info(), cwd: dir, conversationId: selected.id, topicId: topicId() }
        setInfo(view)
        return view
      }
      const previousUncommitted = uncommitted
      uncommitted = true
      const forked = await runtime.fork({ cwd: dir })
      requireCurrent(runtime, token)
      if (!forked.ok) {
        uncommitted = previousUncommitted
        const problem = forked.reason === 'unavailable' ? t('main.main.this.assistant.version.cannot.change.working.directories')
          : forked.reason === 'missing' ? t('main.main.this.conversation.has.ended.try.again.later')
            : t('main.main.could.not.change.working.directory', { reason: forked.reason })
        throw new Error(problem)
      }
      directory = dir
      const next = { ...forked.info, remembersHistory: true }
      selected = history().create({ sessionId: next.sessionId, mode: next.mode, model: next.model, cwd: dir, parentId: stored ? previous.id : null, topicId: previousTopic })
      history().rememberMain?.(selected)
      const view = { ...next, conversationId: selected.id, topicId: topicId() }
      setInfo(view)
      uncommitted = false
      return view
    })
  }

  async function forkBack(request: { words: string, occurrence: number, sourceId?: string }) {
    if (uncommitted) throw preparing()
    const runtime = agent(), token = selectionToken
    if (!runtime) return { ok: false as const, reason: 'unavailable' }
    const previousUncommitted = uncommitted
    uncommitted = true
    const forked = await runtime.fork(request)
    requireCurrent(runtime, token)
    if (forked.ok) { setInfo({ ...forked.info, remembersHistory: true }); uncommitted = true }
    else uncommitted = previousUncommitted
    return forked
  }

  async function reloadAgent() {
    const runtime = agent(), token = selectionToken
    if (!runtime) throw unavailable()
    uncommitted = true
    const started = await runtime.reloadSession()
    requireCurrent(runtime, token)
    selected = { ...current(), sessionId: started.sessionId }
    const view = { ...started, conversationId: selected.id, topicId: topicId(), remembersHistory: Boolean(started.resumed || !hasStored(selected.id)) }
    setInfo(view)
    uncommitted = false
    return view
  }

  /** Hold admission through the caller's history/rewind writes and select(), including same-session segments. */
  function withSelection<T>(work: (ops: { switchAgent: typeof switchAgent, forkAgent: typeof forkBack, reloadAgent: typeof reloadAgent, select: typeof commitSelection }) => Promise<T>): Promise<T> {
    requireIdle()
    return transition(async () => {
      const runtime = agent(), token = selectionToken
      let active = true
      const check = () => { if (!active || agent() !== runtime || selectionToken !== token) throw unavailable() }
      try {
        const result = await work({
          switchAgent: (...args) => { check(); return switchAgent(...args) },
          forkAgent: request => { check(); return forkBack(request) },
          reloadAgent: () => { check(); return reloadAgent() },
          select: next => { check(); commitSelection(next) },
        })
        check()
        return result
      } finally { active = false }
    })
  }

  function discardStaleCarry() {
  }

  return {
    open, current, select, reset, cwd, topicId, startingIn, ready, switchDirectory, withSelection,
    clearContext: (prepare: (model: string | null, commit: (id: string) => void) => Promise<StartedConversation>) => {
      requireIdle()
      if (uncommitted) throw preparing()
      return transition(async () => {
        const runtime = agent(), token = selectionToken
        if (!runtime) throw unavailable()
        const store = history()
        if (!flushHistory()) throw new Error(t('context.unsaved'))
        const started = await prepare(info().modelValue ?? null, id => {
          requireCurrent(runtime, token)
          const next = store.create({ sessionId: id, cwd: cwd() })
          if (!store.rememberMain) throw unavailable()
          store.rememberMain(next)
          selected = next
          carry = null
        })
        const view = { ...started, remembersHistory: true, conversationId: current().id, topicId: topicId() }
        setInfo(view)
        return view
      })
    },
    compact: (run: () => Promise<boolean>) => {
      requireIdle()
      if (uncommitted) throw preparing()
      return transition(run)
    },
    isChanging: () => changing || uncommitted,
    context: (): ConversationContext => ({ conversationId: current().id, sessionId: current().sessionId }),
    carryNext: (conversationId: string, text: string) => { carry = { conversationId, text } },
    discardStaleCarry,
    takeCarried: () => {
      discardStaleCarry()
      const text = carry?.conversationId === current().id ? carry.text : null
      carry = null
      return text
    },
  }
}
