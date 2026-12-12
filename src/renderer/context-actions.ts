import { t } from '../shared/i18n/translate.ts'
import { contextBusy } from './state.ts'

export function createContextActions({ api, getState, dispatch, toast, focus, jump }: {
  api: Pick<AgentApi, 'compactContext' | 'newSession'>
  getState: () => State
  dispatch: (action: Action) => void
  toast: (text: string) => void
  focus: () => void
  jump: () => void
}) {
  async function run(clear: boolean) {
    if (contextBusy(getState())) return
    dispatch({ type: 'session_switching', compacting: !clear })
    try {
      if (clear) {
        const info = await api.newSession()
        dispatch({ type: 'new_session', info, at: Date.now() })
        jump()
      } else {
        const compacted = await api.compactContext()
        dispatch({ type: 'context_settled', compacted })
        toast(t(compacted ? 'context.done' : 'context.skip'))
      }
    } catch {
      dispatch({ type: 'session_switch_failed' })
      toast(t('context.failed'))
    }
    focus()
  }
  return { compactContext: () => run(false), clearContext: () => run(true) }
}
