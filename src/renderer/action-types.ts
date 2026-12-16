import type { ConversationPayloads } from './conversation-types.ts'
import type { KeptTask, MemoryFileDetailView, ScheduleView } from '../shared/ipc-results.ts'
import type { MemoryFileCreateRequest, MemoryFileListResult, MemoryManagedFileIdentity, MemoryManagedFileVersion, MemoryFileForgetRequest } from '../memory/contracts/file-management.ts'
import type { ModelDraft, ModelEntry, ModelRow, DiscoveredModel } from './model-types.ts'
import type { ProposalCard, ProposalDraft } from './proposal-types.ts'
import type { CapabilityTab, ImportKind, ImportScanView, ImportSourceView } from './capability-types.ts'

type Info = AgentInfo
type SavedMessage = Pick<ThreadMessage, 'role' | 'text' | 'receipt' | 'images' | 'quote' | 'sourceId' | 'delivery'> & { key?: string }
type ReadConversation = { id: string, messages: readonly SavedMessage[], offset?: number, total?: number, records?: readonly unknown[], updatedAt?: number, parentId?: string | null, createdAt?: number | null }
type Settings = Partial<State['settings']>
type Review = State['review']
export type MemoryFileSelection = { identity: MemoryManagedFileIdentity }
export type MemoryFileDraft = { title: string, text: string }
export type MemoryFileForget = {
  id: number
  request: MemoryFileForgetRequest
  phase: 'confirm' | 'unconfirmed' | 'pending' | 'complete' | 'conflict'
  title?: string
  error?: string
}
export type MemoryFileEditor = {
  id: number
  draft: MemoryFileDraft
  retry?: MemoryFileCreateRequest
  error?: string
  conflict?: boolean
} & ({ kind: 'create' } | {
  kind: 'edit'
  identity: MemoryManagedFileIdentity
  version: MemoryManagedFileVersion
  originalTitle: string
})
/** Closed payload table: adding a UI operation requires naming its payload, never an open action dictionary. */
export interface ActionPayloads extends ConversationPayloads {
  diagnostics_loading: {}
  diagnostics_loaded: { status: import('../shared/ipc-results.ts').IpcResults['diagnostics:status'] }
  diagnostics_load_failed: {}
  diagnostics_busy: { kind: import('./diagnostics-types.ts').DiagnosticControl }
  diagnostics_done: { notice: import('./diagnostics-types.ts').DiagnosticNotice | null }
  diagnostics_debug_expired: {}
  ready: { info: Info }
  initialization_status: { status: 'loading' | 'ready' | 'failed', reason?: import('./initialization-actions.ts').InitializationFailure }
  initialization_turn: { turn: import('../shared/renderer-sync.ts').ActiveTurnSnapshot }
  initialization_snapshot: { snapshot: import('../shared/renderer-sync.ts').RendererSnapshot }
  config_applied: { info: Partial<Info> }
  history_loaded: { conversationId?: string | null, cwd?: string | null, messages: readonly SavedMessage[], offset?: number, records?: readonly unknown[], savedAt?: number, folds?: State['folds'], parentId?: string | null, createdAt?: number | null }
  context_settled: { compacted: boolean }
  session_switching: { compacting?: boolean }
  session_switch_failed: {}
  new_session: { info?: Info | null, at?: number | null }
  workdir_switched: { info: Info }
  topic_menu: { open: boolean }
  trace_restored: { conversationId: string, available: boolean, trace: null | Pick<ConversationView, 'thoughts' | 'tools' | 'modelCalls' | 'timeline'> }
  trace_invalidated: { currentSession: boolean }
  reveal_tick: { dt: number }
  picker_toggle: {}
  picker_close: {}
  settings_open: {}
  settings_close: {}
  settings_loaded: { view: Settings }
  settings_busy: {}
  settings_failed: { message: string }
  settings_saved: { view: Settings, notice: string | null }
  permission_menu: { open: boolean }
  permission_busy: {}
  permission_done: { level?: string | null }
  browser_clear: { phase: 'idle' | 'confirm' | 'busy' | 'done' | 'failed' }
  images_confirm: { open: boolean }
  images_busy: {}
  images_done: { usage?: State['settings']['images'] }
  trace_detail_open: { key: string, conversationId: string, loading: boolean }
  trace_detail_loaded: { key: string, conversationId: string, request: import('../shared/trace.ts').ModelCallDetail | null }
  trace_detail_failed: { key: string, conversationId: string, message: string }
  trace_detail_close: {}
  open_drawer: { tab: string }
  close_drawer: {}
  toggle_drawer: {}
  toggle_island: {}
  close_island: {}
  quote_set: { quote: import('../shared/file-quote.ts').ConversationQuote }
  quote_clear: {}
  hub_close: {}
  earlier_loading: {}
  earlier_loaded: { segments: readonly Segment[], hasMore: boolean }
  earlier_failed: {}
  history_open: {}
  execution_open: { turn?: string }
  history_close: {}
  history_toggle: {}
  history_query: { query: string }
  history_results: { query: string, results: State['history']['results'] }
  history_results_invalidated: {}
  toast_show: { toast: NonNullable<State['toast']> }
  toast_hide: { key: number }
  tab_activate: { id?: number, direction?: number }
  tab_close: { id: number }
  terminal_open: { id: number }
  tab_tree: { open: boolean }
  files_listed: { path: string, truncated?: boolean, entries: State['files']['folders'][string] }
  files_toggled: { path: string }
  files_selected: { path: string, anchor?: string, travel?: number, source?: import('../shared/file-preview.ts').TaskFileSource, bookmark?: { label: string, offset: number } }
  browser_open: { page: import('../shared/browser.ts').BrowserPage }
  browser_update: { page: import('../shared/browser.ts').BrowserPage }
  browser_forget: {}
  files_expand: {}
  files_updated: {}
  files_resolving: { input: string, source?: import('../shared/file-preview.ts').TaskFileSource }
  files_leave: {}
  files_task_pending: { key: import('../shared/file-preview.ts').TaskFileKey | null }
  files_task_list: { key: import('../shared/file-preview.ts').TaskFileKey | null, list: import('../shared/file-preview.ts').TaskFileList }
  files_reset: {}
  files_position: { top: number }
  files_sources: { links: readonly { href: string, title: string }[] }
  files_previewed: { preview: import('../shared/file-preview.ts').FilePreview, extra?: import('../shared/file-preview.ts').FilePreview[], replace?: boolean }
  files_more: {}
  files_apps: { path: string, apps: State['files']['apps'][string] }
  files_menu: { open: boolean }
  files_view: { mode: string }
  files_failed: { message: string }
  files_stale: {}
  models_loaded: { view: Partial<State['models']> }
  models_busy: {}
  models_failed: { message: string }
  models_saved: { view: Partial<State['models']>, notice: string }
  models_draft_open: { provider?: { id: string, models: readonly ModelEntry[] } | null }
  models_draft_close: {}
  models_row_add: {}
  models_row_remove: { key: number }
  models_row_move: { key: number, delta: -1 | 1, rows?: readonly ModelRow[] }
  models_discovering: {}
  models_discovered: { models: readonly DiscoveredModel[] }
  models_discovery_failed: { message: string }
  models_discovery_query: { query: string }
  models_discovery_pick: { id: string }
  models_discovery_close: {}
  models_adopt: { rows: readonly ModelRow[] }
  memory_loaded: { data: Pick<State['memory'], 'habits'> & { cleanupPending?: number, residentProfile?: State['memory']['residentProfile'] } }
  memory_load_failed: { message: string }
  memory_open: { view?: string }
  memory_close: {}
  memory_busy: {}
  memory_failed: { message: string }
  memory_dream_status: { status: State['memory']['dream'] }
  memory_dream_requesting: { busy: boolean }
  memory_index_rebuild: { busy: boolean }
  memory_files_query: { query: string }
  memory_files_invalidated: {}
  memory_files_loading: {}
  memory_files_listed: { query: string, page: MemoryFileListResult, more: boolean }
  memory_files_list_failed: { message: string }
  memory_file_select: { selection: MemoryFileSelection | null }
  memory_file_loading: {}
  memory_file_read: { selection: MemoryFileSelection, detail: MemoryFileDetailView }
  memory_file_read_failed: { selection: MemoryFileSelection, message: string }
  memory_file_editor: { editor: MemoryFileEditor | null }
  memory_file_write_busy: { busy: boolean }
  memory_file_write_failed: { message: string }
  memory_file_forget: { forget: MemoryFileForget | null }
  memory_file_forget_started: { id: number }
  memory_file_forgotten: { id: number, cleanup: 'pending' | 'complete' }
  extensions_loaded: { view: Partial<State['extensions']> }
  extensions_busy: {}
  extensions_failed: { message: string }
  extensions_saved: { view: Partial<State['extensions']>, notice: string | null, importNote?: string | null }
  extensions_import_menu: { open?: boolean }
  extensions_edit: { server: { name: string, type: string, envNames: string[], headerNames: string[], missingNames?: string[] } | null }
  extensions_edit_type: { kind: string }
  extensions_edit_key_add: {}
  extensions_edit_key_remove: { id: string | number }
  plugins_loaded: { view: Partial<State['plugins']> }
  plugins_busy: {}
  plugins_inspecting: {}
  plugins_failed: { message: string }
  plugins_spec: { spec: State['plugins']['spec'], filled?: boolean }
  plugins_inspected: { inspection: State['plugins']['inspection'] }
  plugins_changed: { view: Partial<State['plugins']>, notice?: string | null, pendingBuilds?: State['plugins']['pendingBuilds'] }
  plugins_source_saved: { view: Partial<State['plugins']>, notice?: string | null }
  plugins_dismiss: {}
  plugins_catalog_query: { query: string }
  plugins_catalog_searching: {}
  plugins_catalog_found: { entries: State['plugins']['catalog']['entries'] }
  plugins_catalog_failed: { problem: string }
  capabilities_open: { tab?: CapabilityTab, id?: string | null }
  capabilities_close: {}
  capabilities_tab: { tab: CapabilityTab }
  capabilities_select: { id: string | null }
  capabilities_query: { query: string }
  import_opening: { kind: ImportKind }
  import_sources: { flow: number, sources: readonly ImportSourceView[] }
  import_busy: { flow: number }
  import_scanned: { flow: number, scan: ImportScanView }
  import_back: {}
  import_pick: { entry: string, on: boolean }
  import_failed: { flow: number, message: string | null }
  import_close: {}
  schedule_proposed: { proposal: ProposalCard['proposal'] }
  proposal_editing: { id: string, editing: boolean }
  proposal_busy: { id: string, draft?: ProposalDraft }
  proposal_settled: { id: string, status: ProposalCard['status'], accepted?: ProposalCard['accepted'], proposal?: ProposalCard['proposal'] }
  proposal_failed: { id: string, message: string, draft?: ProposalDraft }
  review_loading: {}
  review_loaded: { topics: Review['topics'], hasMore: boolean, fresh?: boolean }
  review_failed: {}
  review_filter: { filter: string }
  review_open: { key: string }
  review_focus: { key: string, title: string, at?: number | null, head?: string | null, found?: string | null, notice?: string | null }
  review_unfocus: {}
  review_read: { key: string, read?: number, whole?: boolean, messages: readonly import('./review-types.ts').ReaderMessage[], records?: readonly import('./review-types.ts').ReaderRecord[], from?: number, total?: number }
  review_read_loading: { read: number, edge: import('./review-types.ts').ReaderEdge }
  review_read_more: { read: number, edge: import('./review-types.ts').ReaderEdge, part: null | { messages: readonly import('./review-types.ts').ReaderMessage[], records?: readonly import('./review-types.ts').ReaderRecord[], from: number, total: number } }
  rewind_edit: { id: string }
  rewind_cancel: {}
  rewind_busy: {}
  rewind_confirm: { id: string, text: string, effects: unknown }
  rewind_confirm_cancel: {}
  rewind_failed: {}
  fold_opened: { id: string, messages: readonly SegmentMessage[], records?: readonly unknown[] }
  fold_closed: { id: string }
  rewound: { conversation: ReadConversation, info: Info, folds: State['folds'] }
  workdir_loaded: { view: Partial<State['workDir']> & { current: string, defaultDir: string, isDefault: boolean } }
  workdir_menu: { open: boolean }
  workdir_confirm: { dir: string | null }
  workdir_switching: {}
  workdir_failed: { message: string | null }
  tasks_list_folded: { folded: boolean }
  task_asked: { taskId: string, text: string, images?: readonly { id: string }[], at: number }
  tasks_restored: { list: readonly KeptTask[] }
  tasks_page_open: { taskId?: string | null }
  tasks_page_close: {}
  tasks_page_select: { taskId: string }
  schedules_open: { id?: string | null }
  schedules_close: {}
  schedules_select: { id: string }
  schedules_loaded: { schedules: readonly ScheduleView[], clearExplicit?: boolean }
  schedules_busy: {}
  schedules_done: {}
  schedules_failed: { message: string | null }
  tasks_seen_restored: { ids: readonly string[] }
  tasks_page_steps: { open?: boolean }
  tasks_page_all_steps: {}
  task_closed: { taskId: string }
  theme_applied: { theme: import('../shared/theme.ts').ThemeState }
  theme_synced: { theme: import('../shared/theme.ts').ThemeState }
  theme_saving: { theme: import('../shared/theme.ts').ThemePreference }
  theme_failed: {}
}

export interface TaskStream { taskId: string, runId: string, seq: number, at: number }
export interface TaskPayloads {
  task_update: TaskStream & ConversationPayloads['acp_update']
  task_permission_request: TaskStream & ConversationPayloads['permission_request']
  task_permission_closed: TaskStream & ConversationPayloads['permission_closed']
  task_question: TaskStream & ConversationPayloads['question_request']
  task_question_closed: TaskStream & ConversationPayloads['question_closed']
  task_steer: TaskStream & ConversationPayloads['user_steer']
  task_steer_retracted: TaskStream & ConversationPayloads['user_steer_retracted']
  task_end: TaskStream & ConversationPayloads['turn_end'] & { message?: string | null }
  task_question_pick: { taskId: string, questionId: string } & ConversationPayloads['question_pick']
  task_question_custom: { taskId: string, questionId: string, id: string, text: string }
  task_question_answered: { taskId: string } & ConversationPayloads['question_answered']
  task_snapshot: { snapshot: import('../shared/ipc-results.ts').WindowSnapshot }
}
export type AllPayloads = ActionPayloads & TaskPayloads
export type AppAction = { [K in keyof AllPayloads]: { type: K } & AllPayloads[K] }[keyof AllPayloads]
export type PayloadFor<K extends keyof AllPayloads> = AllPayloads[K] & { type?: K }
export type ActionHandlers = { [K in keyof AllPayloads]?: (state: State, action: PayloadFor<K>) => State }
/** Dynamic lookup retains a checked key/payload pair; the assertion is only function variance. */
export function handleAction(state: State, action: AppAction, handlers: ActionHandlers): State {
  const handler = handlers[action.type] as ((state: State, action: AppAction) => State) | undefined
  return handler ? handler(state, action) : state
}
