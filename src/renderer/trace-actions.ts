import { t } from '../shared/i18n/translate.ts'
import type { traceItems } from './selectors.ts'

type TraceItem = ReturnType<typeof traceItems>[number]

export function createTraceActions({ api, getState, dispatch, errorMessage, showToast, copyText = text => navigator.clipboard.writeText(text) }: Pick<ActionDeps, 'getState' | 'dispatch' | 'errorMessage' | 'showToast'> & {
  api: Pick<AgentApi, 'loadModelRequest'>
  copyText?: (text: string) => Promise<void>
}) {
  async function open(item: TraceItem, ownerId?: string) {
    const state = getState()
    const conversationId = ownerId ?? state.conversationId
    if (!conversationId) return
    const entry = item.entry
    if (!ownerId && (state.drawer !== 'trace' || state.island)) dispatch({ type: 'open_drawer', tab: 'trace' })
    dispatch({ type: 'trace_detail_open', key: item.key, conversationId, loading: entry.kind === 'model' })
    if (entry.kind !== 'model') return
    const taskCalls = ownerId
      ? state.tasks.list.find(task => (task.segmentId ?? task.id) === ownerId)?.view.modelCalls
      : undefined
    const call = taskCalls?.[entry.ref] ?? state.modelCalls[entry.ref]
    if (!call) {
      dispatch({ type: 'trace_detail_failed', key: item.key, conversationId, message: t('trace.detail.unavailable') })
      return
    }
    const revision = getState().traceRevision
    try {
      const request = await api.loadModelRequest(conversationId, call.sessionId, call.turn, call.step)
      if (getState().traceRevision !== revision) return
      const active = getState().traceDetail
      if (active?.key !== item.key || active.conversationId !== conversationId) return
      dispatch({ type: 'trace_detail_loaded', key: item.key, conversationId, request })
    } catch (error) {
      if (getState().traceRevision !== revision) return
      const active = getState().traceDetail
      if (active?.key !== item.key || active.conversationId !== conversationId) return
      dispatch({ type: 'trace_detail_failed', key: item.key, conversationId, message: errorMessage(error) })
    }
  }

  return {
    open,
    close() { dispatch({ type: 'trace_detail_close' }) },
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
