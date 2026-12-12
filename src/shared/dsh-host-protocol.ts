import type { Decided, TaskModality } from './request-routing/channel.ts'
import type { WorkListEntry } from './work-list.ts'

export interface HostWorkListResponse {
  readonly now: number
  readonly items: readonly WorkListEntry[]
}

export interface HostWorktreeAdoptionGrant {
  readonly previousSessionId: string
  readonly branches: readonly string[]
}

export interface HostTaskRouteRequest {
  readonly sessionId: string
  readonly preferredProvider?: string
  readonly foregroundModel?: { readonly provider: string, readonly model: string }
  readonly modality?: TaskModality
  readonly resumed?: boolean
}

export interface HostTaskRouteResponse {
  readonly ok: boolean
  readonly provider?: string
  readonly model?: string
}

export const DSH_HOST_PROTOCOL_VERSION = 1

export const HOST_RPC_INVALID_REQUEST = -32600
export const HOST_RPC_METHOD_NOT_FOUND = -32601
export const HOST_RPC_INVALID_PARAMS = -32602
export const HOST_RPC_INTERNAL_ERROR = -32603

export type DshSessionRole = 'main' | 'task' | 'unattended'

export type HostStopReason = 'end_turn' | 'max_tokens' | 'cancelled'

export interface HostHelloFrame {
  readonly type: 'viva_host_hello'
  readonly version: typeof DSH_HOST_PROTOCOL_VERSION
  readonly role: 'backend' | 'dsh'
  readonly token: string
}

export interface HostConfigChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export interface HostConfigGroup {
  readonly group: string
  readonly name: string
  readonly options: readonly HostConfigChoice[]
}

export type HostConfigOption =
  | {
      readonly id: string
      readonly name: string
      readonly category?: string
      readonly type: 'select'
      readonly currentValue: string
      readonly options: ReadonlyArray<HostConfigChoice | HostConfigGroup>
    }
  | {
      readonly id: string
      readonly name: string
      readonly category?: string
      readonly type: 'boolean'
      readonly currentValue: boolean
    }

export type HostPromptBlock =
  | { readonly type: 'text', readonly text: string }
  | { readonly type: 'image', readonly mimeType: string, readonly path?: string, readonly data?: string }

export interface HostPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: string
}

export interface HostToolCallSummary {
  readonly toolCallId: string
  readonly title?: string
  readonly kind?: string
  readonly rawInput?: unknown
}

export type HostStreamBlock = {
  readonly type: 'text' | 'reasoning'
  readonly text: string
}

export type HostVivaStreamUpdate =
  | {
      readonly sessionUpdate: 'viva_stream'
      readonly key: string
      readonly kind: 'start'
    }
  | {
      readonly sessionUpdate: 'viva_stream'
      readonly key: string
      readonly kind: 'delta'
      readonly index: number
      readonly blockType: 'text' | 'reasoning'
      readonly text: string
    }
  | {
      readonly sessionUpdate: 'viva_stream'
      readonly key: string
      readonly kind: 'block'
      readonly index: number
      readonly blockType: 'text' | 'reasoning'
      readonly text: string
    }
  | {
      readonly sessionUpdate: 'viva_stream'
      readonly key: string
      readonly kind: 'settle'
      readonly blocks: readonly HostStreamBlock[]
      readonly before?: { readonly text?: string, readonly reasoning?: string }
    }

export type HostToolContentBlock =
  | { readonly type: 'text', readonly text: string }
  | { readonly type: 'image', readonly data: string, readonly mimeType: string }

export type HostSessionUpdate =
  | HostVivaStreamUpdate
  | {
      readonly sessionUpdate: 'tool_call'
      readonly toolCallId: string
      readonly title: string
      readonly kind: string
      readonly status: string
      readonly rawInput?: unknown
    }
  | {
      readonly sessionUpdate: 'tool_call_update'
      readonly progressTurn?: string
      readonly toolCallId: string
      readonly status: 'completed' | 'failed'
      readonly content?: ReadonlyArray<{ readonly type: 'content', readonly content: HostToolContentBlock }>
    }
  | {
      readonly sessionUpdate: 'usage_update'
      readonly used: number
      readonly size: number
    }
  | {
      readonly sessionUpdate: 'config_option_update'
      readonly configOptions: readonly HostConfigOption[]
    }

export type HostReportEvent = {
  readonly type: 'report_written' | 'report_read' | 'report_dropped'
  readonly sessionId: string
  readonly reportId: string
}

export type HostSteerReply =
  | { readonly ok: true }
  | { readonly ok: false, readonly reason: 'missing' | 'idle' | 'invalid' | 'failed' }

export type HostForkReply =
  | { readonly ok: true, readonly sessionId: string }
  | { readonly ok: false, readonly reason: 'missing' | 'invalid' | 'failed', readonly message?: string }

/** Requests sent from Viva Backend to DSH (`plugins/host`). */
export interface BackendToHostRequests {
  'host.initialize': {
    params: Record<string, never>
    result: { readonly imagePromptEnabled: boolean, readonly canResume: boolean }
  }
  'session.create': {
    params: {
      readonly cwd: string
      readonly role?: DshSessionRole
      readonly adoptWorktrees?: HostWorktreeAdoptionGrant
    }
    result: { readonly sessionId: string, readonly configOptions: readonly HostConfigOption[] }
  }
  'session.resume': {
    params: { readonly sessionId: string, readonly cwd: string, readonly role?: DshSessionRole }
    result: { readonly configOptions: readonly HostConfigOption[] }
  }
  'session.close': {
    params: { readonly sessionId: string }
    result: Record<string, never>
  }
  'session.setConfig': {
    params: { readonly sessionId: string, readonly configId: string, readonly value: string | boolean }
    result: { readonly configOptions: readonly HostConfigOption[] }
  }
  'session.prompt': {
    params: {
      readonly sessionId: string
      readonly blocks: readonly HostPromptBlock[]
      readonly role?: DshSessionRole
      readonly source?: Readonly<Record<string, unknown>>
    }
    result: { readonly stopReason: HostStopReason, readonly finalReply: boolean }
  }
  'session.cancel': {
    params: { readonly sessionId: string }
    result: Record<string, never>
  }
  'session.steer': {
    params: {
      readonly sessionId: string
      readonly text: string
      readonly source?: Readonly<Record<string, unknown>>
    }
    result: HostSteerReply
  }
  'task.progress': { params: import('./task-progress.ts').ProgressRequest & { target: import('./model-value.ts').ModelChoice }, result: string | null }
  'session.compact': { params: { sessionId: string }, result: { compacted: boolean } }
  'session.fork': {
    params: {
      readonly sessionId: string
      readonly before?: number
      readonly words?: string
      readonly occurrence?: number
      readonly sourceId?: string
      readonly cwd?: string
    }
    result: HostForkReply
  }
  'report.status': {
    params: { readonly sessionId: string, readonly reportId: string, readonly token: string }
    result: { readonly status: 'read' | 'pending' | 'none' | 'missing' | 'failed' }
  }
  'routing.bind': {
    params: { readonly sessionId: string }
    result: Record<string, never>
  }
  'routing.foreground': {
    params: { readonly sessionId: string | null }
    result: Record<string, never>
  }
  'routing.routeTask': {
    params: HostTaskRouteRequest
    result: HostTaskRouteResponse
  }
}

/** Requests sent from DSH (`plugins/host` / `plugins/routing`) to Viva Backend. */
export interface HostToBackendRequests {
  'browser.execute': {
    params: import('./browser-tool.ts').BrowserRequest
    result: string
  }
  'permission.request': {
    params: {
      readonly sessionId: string
      readonly toolCall: HostToolCallSummary
      readonly options: readonly HostPermissionOption[]
    }
    result: {
      readonly outcome:
        | { readonly outcome: 'cancelled' }
        | { readonly outcome: 'selected', readonly optionId: string }
    }
  }
  'routing.decide': {
    params: {
      readonly sessionId: string
      readonly requestId: string
      readonly plan: unknown
    }
    result: Decided
  }
  'routing.workList': {
    params: { readonly sessionId: string }
    result: HostWorkListResponse
  }
}

/** Ordered notifications pushed from Viva Backend to DSH (`plugins/host` plugin multiplexer). */
export interface BackendToHostNotifications {
  'plugin.message': unknown
}

/** Ordered notifications pushed from DSH (`plugins/host` / `plugins/routing`) to Viva Backend. */
export interface HostToBackendNotifications {
  'browser.cancel': Pick<import('./browser-tool.ts').BrowserRequest, 'sessionId' | 'callId'>
  'session.update': {
    readonly sessionId: string
    readonly update: HostSessionUpdate
  }
  'session.running': {
    readonly sessionId: string
  }
  'report.event': HostReportEvent
  'routing.budgetNotice': Readonly<Record<string, unknown>>
  'plugin.message': unknown
}

export class HostRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'HostRpcError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

export function isDeltaSessionUpdate(
  method: string,
  params: unknown,
): params is {
  readonly sessionId: string
  readonly update: Extract<HostVivaStreamUpdate, { readonly kind: 'delta' }>
} {
  if (method !== 'session.update' || typeof params !== 'object' || params === null) return false
  const record = params as { sessionId?: unknown, update?: unknown }
  if (typeof record.sessionId !== 'string' || typeof record.update !== 'object' || record.update === null) return false
  const update = record.update as { sessionUpdate?: unknown, kind?: unknown, key?: unknown, index?: unknown, blockType?: unknown, text?: unknown }
  return update.sessionUpdate === 'viva_stream'
    && update.kind === 'delta'
    && typeof update.key === 'string'
    && typeof update.index === 'number'
    && Number.isSafeInteger(update.index)
    && update.index >= 0
    && (update.blockType === 'text' || update.blockType === 'reasoning')
    && typeof update.text === 'string'
}
