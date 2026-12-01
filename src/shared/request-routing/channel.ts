/**
 * Shared routing decision and task-modality types between Viva's backend (`src/backend/dsh-bridge.ts`) and
 * `plugins/routing` over the single-channel `dsh-host-protocol` RPC (`routing.bind`, `routing.decide`,
 * `routing.foreground`, `routing.routeTask`).
 */
import type { Receipt } from './protocol.ts'

/** The app's answer to a decision: accepted, with what became of each action, or refused and why. */
export type Decided = { accepted: true, receipts: Receipt[] } | { accepted: false, reason: string }

export const TASK_MODALITIES = ['any', 'require-image'] as const
export type TaskModality = (typeof TASK_MODALITIES)[number]
