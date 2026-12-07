import type { QuestionAnswer } from '../shared/question-answer.ts'
import type { MessageQuote } from '../shared/message-quote.ts'
import type { ModelCallSummary } from '../shared/trace.ts'

export interface StreamBlock { index: number, text: string }
export interface StreamText { id: string, text: string, open?: boolean, at?: number, streamKey?: string, streamBlocks?: readonly StreamBlock[] }
export interface TurnReceipt { ms: number, stopReason?: string, tools?: number, thoughts?: number }
export interface ConversationMessage extends StreamText {
  role: string
  sourceId?: string
  delivery?: 'pending' | 'not-sent'
  /** True once backend confirmed this prompt entered the foreground history writer (cannot be retracted on later errors). */
  persisted?: boolean
  shown?: number
  receipt?: TurnReceipt | null
  restored?: boolean
  images?: readonly { id: string }[]
  quote?: MessageQuote
  via?: string | null
  steered?: boolean
  failed?: boolean
  asked?: string
  taskId?: string
  cardsAfter?: readonly string[]
}
export interface ConversationTool {
  id?: string
  title: string
  kind?: string
  status?: string
  rawInput?: unknown
  locations?: readonly { path: string, line?: number | null }[]
  rawOutput?: unknown
  at?: number
}
export type DoneNotice = 'fresh' | 'still' | 'seen'
export interface MemoryInjection { at: number, fixed?: string | null, pushed?: readonly { names: string[], text: string }[] }
interface TraceBase { ref: string, at: number }
export type ConversationTrace = TraceBase & (
  | { kind: 'thought' } | { kind: 'tool' } | { kind: 'model' }
  | { kind: 'permission', title: string, request?: AskedPermission } | { kind: 'question', title: string, questions?: readonly QuestionItem[] } | { kind: 'secret', title: string, server?: string, names?: readonly string[] }
  | { kind: 'decision', title: string, allowed: boolean, choice: string }
  | { kind: 'answer', title: string, answered: boolean }
  | { kind: 'secret_answer', title: string, provided: boolean }
  | { kind: 'memory', injection: MemoryInjection }
)
export interface AskedQuestion { questionId: string, questions: readonly QuestionItem[], picks: Readonly<Record<string, readonly string[]>>, custom?: Readonly<Record<string, string | undefined>> }
export interface AskedPermission { requestId: string, title: string, kind: string, toolCallId: string | null, rawInput: unknown, options: readonly PermissionOption[] }
export interface AskedSecret { requestId: string, server: string, names: readonly string[] }
export interface ConversationState {
  phase: 'idle' | 'working' | 'waiting' | 'asking' | 'stopping' | 'error'
  messages: readonly ConversationMessage[]
  /** Earlier persisted messages omitted before `messages[0]` in the foreground sliding window. */
  historyOffset?: number
  thoughts: readonly StreamText[]
  tools: Readonly<Record<string, ConversationTool>>
  modelCalls: Readonly<Record<string, ModelCallSummary>>
  timeline: readonly ConversationTrace[]
  permission: AskedPermission | null
  question: AskedQuestion | null
  secret: AskedSecret | null
  turn: { startedAt: number, tools: number, thoughts: number, by?: string, messageCount?: number, id?: string } | null
  stoppedReplayLost: boolean
  stopUnconfirmed: boolean
  lastReceipt: TurnReceipt | null
  /**
   * Whether the last turn's 已完成 is still news (done-notice-actions.ts): fresh as it ends, still once her done pose
   * has played a while unwatched, seen once the user has looked (then the island and she are at rest, 待命).
   */
  doneNotice: DoneNotice
  /** Runtime timing of the last completed turn, used to distinguish pending background results from older tasks. */
  completedTurn: { startedAt: number, endedAt: number } | null
  error: string | null
  usage: { used: number, size: number } | null
}
export type VivaStreamUpdate = { sessionUpdate: 'viva_stream', key: string } & (
  | { kind: 'delta' | 'block', index: number, blockType: 'text' | 'reasoning', text: string }
  | { kind: 'settle', blocks: readonly { type: string, text?: string }[], before?: { text?: string, reasoning?: string }, textInHistory?: boolean }
)
type ChunkKind = 'agent_message_chunk' | 'agent_thought_chunk'
type ToolKind = 'tool_call' | 'tool_call_update'
type NonTextContentKind = 'image' | 'audio' | 'resource_link' | 'resource'
type IgnoredUpdateKind =
  | 'user_message_chunk' | 'plan' | 'plan_update' | 'plan_removed'
  | 'available_commands_update' | 'current_mode_update' | 'config_option_update' | 'session_info_update'
  | 'notice' | 'compaction_update' | 'compaction_summary_chunk' | 'subagent_update'
  | 'session_message' | 'session_message_chunk'
/** View projection of host session updates: ignored variants retain only their tag, never opaque payloads. */
export interface VivaModelCallUpdate { sessionUpdate: 'viva_model_call', call: ModelCallSummary }
export type ConversationUpdate = VivaModelCallUpdate | VivaStreamUpdate
  | { [K in ChunkKind]: { sessionUpdate: K, content: { type: 'text', text: string } | { type: NonTextContentKind } } }[ChunkKind]
  | { [K in ToolKind]: { sessionUpdate: K, toolCallId: string, title?: string | null, kind?: string | null, status?: string | null, locations?: readonly { path: string, line?: number | null }[] | null, rawInput?: unknown, rawOutput?: unknown } }[ToolKind]
  | { sessionUpdate: 'usage_update', used: number, size: number }
  | { [K in IgnoredUpdateKind]: { sessionUpdate: K } }[IgnoredUpdateKind]
export interface PermissionRequest { requestId: string, toolCall: { toolCallId?: string, title?: string | null, kind?: string | null, rawInput?: unknown }, options: readonly PermissionOption[], requestedAt?: number }
export interface ForegroundWaits {
  permissions: readonly PermissionRequest[]
  questions: readonly { questionId: string, questions: readonly QuestionItem[], requestedAt?: number }[]
  secrets: readonly AskedSecret[]
}

/** Only conversation payloads. Task identity and stream order belong to separate task actions. */
export interface ConversationPayloads {
  user_prompt: { text: string, sourceId?: string, at: number, via?: string | null, images?: readonly { id: string }[], quote?: MessageQuote, turnId?: string }
  prompt_persisted: { sourceId: string }
  prompt_retracted: { sourceId: string }
  user_steer: { text: string, sourceId?: string, streamKey?: string, via?: string | null, quote?: MessageQuote }
  user_steer_retracted: { streamKey: string }
  steer_failed: { id: string | undefined }
  steer_delivery: { sourceId: string, delivery: 'pending' | 'not-sent' | 'sent' }
  steer_resent: { at: number, turnId?: string }
  agent_turn_started: { at: number, by?: string | null, turnId?: string }
  acp_update: { update: ConversationUpdate, at: number }
  permission_request: PermissionRequest & { at: number }
  permission_resolved: { requestId: string, optionId: string | null, at: number, taskId?: string, permission?: AskedPermission }
  permission_closed: { requestId: string, at?: number }
  question_request: { questionId: string, questions: readonly QuestionItem[], at: number }
  question_pick: { id: string, label: string }
  question_answered: { questionId: string, sourceId?: string, sourceIds?: Readonly<Record<string, string>>, answers: readonly QuestionAnswer[], at: number, inHistory?: boolean, questions?: readonly QuestionItem[] }
  question_closed: { questionId: string, at: number }
  secret_request: AskedSecret & { at: number }
  secret_resolved: { requestId: string, provided: boolean, at: number }
  secret_closed: { requestId: string }
  waits_restored: Partial<ForegroundWaits> & { at: number }
  turn_stopping: { confirmed?: boolean }
  turn_stop_rejected: { turnId: string, phase: ConversationState['phase'] }
  turn_recovered: {}
  turn_end: { stopReason?: string, finalReply?: boolean, at: number }
  done_still: {}
  done_shown: {}
  done_seen: {}
  error: { message: string }
  memory_context: { injected: readonly MemoryInjection[] }
  report_delivered: { conversationId: string | null, sessionId: string | null, reportId: string, text: string, at: number, beforeSource?: string }
}
export type ConversationAction = { [K in keyof ConversationPayloads]: { type: K } & ConversationPayloads[K] }[keyof ConversationPayloads]
export type ConversationHandlers = { [K in keyof ConversationPayloads]?: (view: ConversationState, action: ConversationPayloads[K] & { type?: K }) => ConversationState }
