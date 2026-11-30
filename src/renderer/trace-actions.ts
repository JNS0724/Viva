import { t } from '../shared/i18n/translate.ts'
import type { ModelCallSummary } from '../shared/trace.ts'
import type { traceItems } from './selectors.ts'

type TraceItem = ReturnType<typeof traceItems>[number]

export function createTraceActions({ api, getState, dispatch, errorMessage, showToast, copyText = text => navigator.clipboard.writeText(text) }: Pick<ActionDeps, 'getState' | 'dispatch' | 'errorMessage' | 'showToast'> & {
  api: Pick<AgentApi, 'loadModelRequest'>
  copyText?: (text: string) => Promise<void>
}) {
  let requestSeq = 0
  let activeModelRef: string | null = null
  let loadedAttempts: number | null = null

  async function loadAndCommit(seq: number, revision: number, key: string, conversationId: string, call: ModelCallSummary) {
    try {
      const request = await api.loadModelRequest(conversationId, call.sessionId, call.turn, call.step)
      if (seq !== requestSeq || getState().traceRevision !== revision) return
      const active = getState().traceDetail
      if (active?.key !== key || active.conversationId !== conversationId) return
      dispatch({ type: 'trace_detail_loaded', key, conversationId, request })
    } catch (error) {
      if (seq !== requestSeq || getState().traceRevision !== revision) return
      const active = getState().traceDetail
      if (active?.key !== key || active.conversationId !== conversationId) return
      dispatch({ type: 'trace_detail_failed', key, conversationId, message: errorMessage(error) })
    }
  }

  async function open(item: TraceItem, ownerId?: string) {
    const state = getState()
    const conversationId = ownerId ?? state.conversationId
    if (!conversationId) return
    const seq = ++requestSeq
    const entry = item.entry
    if (!ownerId && (state.drawer !== 'trace' || state.island)) dispatch({ type: 'open_drawer', tab: 'trace' })
    dispatch({ type: 'trace_detail_open', key: item.key, conversationId, loading: entry.kind === 'model' })
    if (entry.kind !== 'model') {
      activeModelRef = null
      loadedAttempts = null
      return
    }
    const taskCalls = ownerId
      ? state.tasks.list.find(task => (task.segmentId ?? task.id) === ownerId)?.view.modelCalls
      : undefined
    const call = taskCalls?.[entry.ref] ?? state.modelCalls[entry.ref]
    if (!call) {
      activeModelRef = null
      loadedAttempts = null
      dispatch({ type: 'trace_detail_failed', key: item.key, conversationId, message: t('trace.detail.unavailable') })
      return
    }
    activeModelRef = entry.ref
    loadedAttempts = call.attempts
    const revision = getState().traceRevision
    await loadAndCommit(seq, revision, item.key, conversationId, call)
  }

  function syncActiveRetry() {
    const state = getState()
    const active = state.traceDetail
    if (!active || !activeModelRef) {
      if (!active) { activeModelRef = null; loadedAttempts = null }
      return
    }
    const taskCalls = state.tasks.list.find(task => (task.segmentId ?? task.id) === active.conversationId)?.view.modelCalls
    const call = taskCalls?.[activeModelRef] ?? (active.conversationId === state.conversationId ? state.modelCalls[activeModelRef] : undefined)
    if (!call || loadedAttempts === null || call.attempts === loadedAttempts) return
    loadedAttempts = call.attempts
    const seq = ++requestSeq
    dispatch({ type: 'trace_detail_open', key: active.key, conversationId: active.conversationId, loading: true })
    void loadAndCommit(seq, state.traceRevision, active.key, active.conversationId, call)
  }

  return {
    open,
    syncActiveRetry,
    close() {
      requestSeq += 1
      activeModelRef = null
      loadedAttempts = null
      dispatch({ type: 'trace_detail_close' })
    },
    async copy(text: string) {
      try {
        await copyText(text)
        showToast(t('trace.copied'))
      } catch (error) {
        showToast(`${t('trace.copy.failed')}: ${errorMessage(error)}`)
      }
    },
  }
}
