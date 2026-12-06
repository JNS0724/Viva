import { Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Receipt } from '../../../src/shared/request-routing/protocol.ts'
import type {
  HostTaskRouteRequest,
  HostTaskRouteResponse,
  HostWorkListResponse,
  HostWorktreeAdoptionGrant,
} from '../../../src/shared/dsh-host-protocol.ts'
import type { BrowserRequest } from '../../../src/shared/browser-tool.ts'

export type HostStreamGate = (sessionId: string, step: number) => boolean

export type HostRouteDecision =
  | { readonly accepted: true, readonly receipts: readonly Receipt[] }
  | { readonly accepted: false, readonly reason: string }
  | { readonly accepted: 'unanswered', readonly reason: string }

export type HostWorkerRole = 'task' | 'unattended'

export interface HostRoutingHandlers {
  onBind(sessionId: string): boolean
  isBound(agent: Agent): boolean
  onBindWorker?(sessionId: string, role: HostWorkerRole): boolean
  isWorkerBound?(agent: Agent, role: HostWorkerRole): boolean
  onUnbind?(sessionId: string): void
  onForeground(sessionId: string | null): void
  onRouteTask(request: HostTaskRouteRequest): Promise<HostTaskRouteResponse>
}

export interface HostPluginPort {
  readonly connected: boolean
  readonly channel?: undefined
  send(message: object, callback?: (error: Error | null) => void): boolean
  on(event: 'message', listener: (message: unknown) => void): HostPluginPort
  on(event: 'disconnect', listener: () => void): HostPluginPort
  off(event: 'message', listener: (message: unknown) => void): HostPluginPort
  off(event: 'disconnect', listener: () => void): HostPluginPort
}

export interface VivaHostBridge {
  setStreamGate(gate: HostStreamGate, onFinalTextShown?: (sessionId: string) => void): () => void
  announce(sessionId: string, text: string, requestId?: string): boolean
  decideRoute(sessionId: string, requestId: string, plan: unknown, signal?: AbortSignal): Promise<HostRouteDecision>
  readWorkList(sessionId: string, signal?: AbortSignal): Promise<HostWorkListResponse>
  getWorktreeAdoptionGrant(sessionId: string): HostWorktreeAdoptionGrant | null
  notifyBudget(notice: Readonly<Record<string, unknown>>): void
  registerRoutingHandlers(handlers: HostRoutingHandlers): () => void
  executeBrowser(request: BrowserRequest, signal: AbortSignal): Promise<string>
  createPluginPort(): HostPluginPort | null
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    vivaHost: VivaHostService
  }
}

export class VivaHostService extends Service implements VivaHostBridge {
  private readonly impl: VivaHostBridge

  constructor(ctx: import('@deepseek-ai/cordis').Context, impl: VivaHostBridge) {
    super(ctx, 'vivaHost')
    this.impl = impl
  }

  setStreamGate(gate: HostStreamGate, onFinalTextShown?: (sessionId: string) => void): () => void {
    return this.impl.setStreamGate(gate, onFinalTextShown)
  }

  announce(sessionId: string, text: string, requestId?: string): boolean {
    return this.impl.announce(sessionId, text, requestId)
  }

  decideRoute(sessionId: string, requestId: string, plan: unknown, signal?: AbortSignal): Promise<HostRouteDecision> {
    return this.impl.decideRoute(sessionId, requestId, plan, signal)
  }

  readWorkList(sessionId: string, signal?: AbortSignal): Promise<HostWorkListResponse> {
    return this.impl.readWorkList(sessionId, signal)
  }

  getWorktreeAdoptionGrant(sessionId: string): HostWorktreeAdoptionGrant | null {
    return this.impl.getWorktreeAdoptionGrant(sessionId)
  }

  notifyBudget(notice: Readonly<Record<string, unknown>>): void {
    this.impl.notifyBudget(notice)
  }

  registerRoutingHandlers(handlers: HostRoutingHandlers): () => void {
    return this.impl.registerRoutingHandlers(handlers)
  }

  executeBrowser(request: BrowserRequest, signal: AbortSignal): Promise<string> {
    return this.impl.executeBrowser(request, signal)
  }

  createPluginPort(): HostPluginPort | null {
    return this.impl.createPluginPort()
  }
}
